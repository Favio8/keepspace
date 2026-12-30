/**
 * Resumable 5 MiB chunked uploader (docs/CONTRACTS.md §2.3, PRD AC-04).
 *
 * Lifecycle of one task (persisted in SQLite `upload_tasks`, so it survives app kills):
 *   local      -> saved on the phone, never auto-submitted
 *   archived   -> authenticated final model + original on the computer, phone original retained
 *   pending    -> waiting for its turn / for the node
 *   uploading  -> POST /api/uploads/init once (`sha256: null`), then PUT /chunk/{i} for every
 *                 missing index. The file is read exactly once, in 512 KiB Base64 slices that feed
 *                 both the chunk buffer and an incremental full-file SHA-256, yielding to the UI
 *                 between slices. On resume, GET /api/uploads/{id} is the source of truth for
 *                 received_chunks; chunks already on the node are only hashed (once, in order).
 *   paused     -> network dropped / 502-504; resumes automatically when the node comes back
 *   completing -> POST /complete { sha256 } -> job_id + space_id
 *   completed  -> upload receipt confirmed, retain the local video pending final publication
 *   retained   -> failed/cancelled/recovery needed, offer export and explicit removal
 *
 * Every chunk also carries `X-Chunk-SHA256` (native expo-crypto digest).
 * `hashing` is a legacy state from older builds (separate pre-hash pass); it is treated as pending.
 */
import NetInfo from '@react-native-community/netinfo';
import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

import { createStore } from '../state/store';
import { deleteUploadTask, listUploadTasks, updateUploadTask, type UploadTaskPatch } from '../storage/database';
import {
  captureLimit, deleteStoredCapture, isStoredCapture, recoverCaptures, saveLocalCapture, storeTemporaryCapture,
  type EnqueueParams,
} from './captureStorage';
import { MANIFEST_LIMITS, UPLOAD_LIMITS, type EngineName, type PairingInfo } from '../types/contracts';
import type { UploadTask } from '../types/local';
import { bytesToHex, decodeBase64Into } from '../utils/base64';
import { Sha256 } from '../utils/sha256';
import { toApiError, type ApiClient } from './apiClient';
import {
  checkNode,
  getClient,
  isOnHomeNetwork,
  isOnline,
  onNodeHealthy,
  onNodeOnline,
  onNodeUnpair,
  nodeStore,
  prefsStore,
  reportUnauthorized,
} from './nodeService';

/** Read granularity: small enough that one slice (decode + hash) never blocks a frame for long. */
const READ_SLICE_BYTES = 512 * 1024;
const RETRIABLE_HTTP = new Set([502, 503, 504]);
const EXPIRED_SESSION_CODES = new Set(['ERR_NOT_FOUND', 'ERR_UPLOAD_EXPIRED']);
function isSessionExpiredError(err: { code: string; status: number }): boolean {
  return EXPIRED_SESSION_CODES.has(err.code) || err.status === 410;
}
/** Bounded exponential backoff for transient network / 502-504 pauses (3s -> 10s -> 30s). */
const RETRY_BACKOFF_MS = [3_000, 10_000, 30_000] as const;

const KEEP_AWAKE_TAG = 'keepspace-upload';
const SPEED_WINDOW_MS = 10_000;

export interface UploadState {
  tasks: UploadTask[];
  activeId: string | null;
  /** Sliding-window upload throughput (bytes/sec) for `activeId`, or null when idle / measuring. */
  speedBps: number | null;
}

export const uploadStore = createStore<UploadState>({ tasks: [], activeId: null, speedBps: null });

export function uploadedBytes(task: UploadTask): number {
  let sum = 0;
  for (const i of task.receivedChunks) {
    sum += Math.max(0, Math.min(task.chunkSize, task.totalSize - i * task.chunkSize));
  }
  return sum;
}

export function uploadPercent(task: UploadTask): number {
  if (task.status === 'hashing') return task.totalSize > 0 ? (task.hashedBytes / task.totalSize) * 100 : 0;
  if (task.status === 'completed' || task.status === 'archived') return 100;
  return task.totalSize > 0 ? (uploadedBytes(task) / task.totalSize) * 100 : 0;
}

async function patchTask(id: string, patch: UploadTaskPatch): Promise<void> {
  await updateUploadTask(id, patch);
  uploadStore.set((prev) => ({
    tasks: prev.tasks.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: new Date().toISOString() } : t)),
  }));
}

function current(id: string): UploadTask | undefined {
  return uploadStore.get().tasks.find((t) => t.id === id);
}

const yieldToUi = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Reads `[position, position + length)` in READ_SLICE_BYTES slices, feeding every slice to
 * `hasher` and (optionally) copying it into `into`. Yields to the event loop between slices.
 */
async function streamRange(
  id: string,
  uri: string,
  position: number,
  length: number,
  hasher: Sha256 | null,
  into: Uint8Array | null,
  signal?: AbortSignal,
): Promise<void> {
  const scratch = into ? null : new Uint8Array(Math.min(READ_SLICE_BYTES, length));
  let done = 0;
  while (done < length) {
    assertNotCancelled(id, signal);
    const len = Math.min(READ_SLICE_BYTES, length - done);
    const b64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position: position + done,
      length: len,
    });
    assertNotCancelled(id, signal);
    let view: Uint8Array;
    if (into) {
      const n = decodeBase64Into(b64, into, done);
      view = into.subarray(done, done + n);
    } else {
      const n = decodeBase64Into(b64, scratch as Uint8Array, 0);
      view = (scratch as Uint8Array).subarray(0, n);
    }
    if (view.length !== len) throw new Error(`读取录像失败（${position + done} 处仅读到 ${view.length}/${len} 字节）`);
    if (hasher) hasher.update(view);
    done += len;
    await yieldToUi();
  }
}

// ---------------------------------------------------------------------------
// Local originals and explicit reconstruction requests
// ---------------------------------------------------------------------------

const pendingSaves = new Map<string, Promise<UploadTask>>();

/** Recording/import is entirely local, even when an eligible computer is already online. */
export function enqueueCapture(params: EnqueueParams): Promise<UploadTask> {
  const saved = uploadStore.get().tasks.find(task => task.fileUri === params.sourceUri);
  if (saved) return Promise.resolve(saved);
  const existing = pendingSaves.get(params.sourceUri);
  if (existing) return existing;
  const operation = saveLocalCapture(params)
    .then((task) => {
      uploadStore.set((prev) => ({ tasks: [...prev.tasks, task] }));
      return task;
    })
    .finally(() => pendingSaves.delete(params.sourceUri));
  pendingSaves.set(params.sourceUri, operation);
  return operation;
}

const archiveListeners = new Set<(task: UploadTask) => void>();

export function onUploadArchived(listener: (task: UploadTask) => void): () => void {
  archiveListeners.add(listener);
  return () => archiveListeners.delete(listener);
}

function notifyArchived(id: string): void {
  const task = current(id);
  if (task) {
    for (const fn of archiveListeners) {
      // A status observer must never make a confirmed receipt look like a failed upload.
      try { fn(task); } catch { /* The next periodic poll will reconcile the job. */ }
    }
  }
}

export type RealEngine = Exclude<EngineName, 'mock'>;

export function availableEngines(info: PairingInfo | null, nodeId: string | null | undefined): RealEngine[] {
  if (!nodeId || info?.node_id !== nodeId || !Array.isArray(info.available_engines)) return [];
  const engines: RealEngine[] = [];
  if (info.available_engines.includes('brush')) engines.push('brush');
  if (info.available_engines.includes('gsplat') && !info.cloud_cleanup_pending) engines.push('gsplat');
  return engines;
}

export function isTransferring(task: UploadTask): boolean {
  return task.status === 'pending' || task.status === 'uploading' ||
    task.status === 'hashing' || task.status === 'completing';
}

/** Exclusive user actions. The upload pump never touches an item while a user change is committing. */
const editing = new Set<string>();

async function withTask<T>(id: string, fn: (task: UploadTask) => Promise<T>): Promise<T> {
  if (editing.has(id) || activeControllers.has(id)) throw new Error('操作正在进行，请稍后重试');
  const task = current(id);
  if (!task || task.status === 'cancelled') throw new Error('找不到这段原片');
  editing.add(id);
  try {
    return await fn(task);
  } finally {
    editing.delete(id);
    if (current(id)?.status === 'pending') void pump();
  }
}

export type CaptureEdit = Pick<UploadTask, 'title' | 'location' | 'extractAudio' | 'preset'>;

export async function editCapture(id: string, options: CaptureEdit): Promise<void> {
  return withTask(id, async task => {
    if (isTransferring(task)) throw new Error('请先暂停上传');
    const title = options.title.trim();
    if (!title || title.length > MANIFEST_LIMITS.titleMax) throw new Error('请填写有效的标题');
    const name = options.location?.name?.trim().slice(0, MANIFEST_LIMITS.locationNameMax) || null;
    const lat = options.location?.lat ?? null;
    const lng = options.location?.lng ?? null;
    const location = name || (lat !== null && lng !== null) ? { name, lat, lng } : null;
    const changed = title !== task.title || options.preset !== task.preset ||
      options.extractAudio !== task.extractAudio || JSON.stringify(task.location) !== JSON.stringify(location);
    if (!changed) return;
    // A partially uploaded session owns an immutable metadata snapshot. Editing an original
    // must not mutate a different job/space or silently submit stale metadata on resume.
    if (task.uploadId && !task.jobId) throw new Error('这次上传的设置已固定，取消上传后可编辑原片');
    await patchTask(id, { title, location, preset: options.preset, extractAudio: options.extractAudio });
  });
}

export async function retryStoreCapture(id: string): Promise<void> {
  return withTask(id, async task => {
    if (task.jobId || task.uploadId || isTransferring(task)) throw new Error('上传任务正在使用这段录像');
    const stored = await storeTemporaryCapture(task);
    uploadStore.set(prev => ({ tasks: prev.tasks.map(t => t.id === id ? stored : t) }));
  });
}

interface SubmitOptions {
  /** Pin the UI's chosen computer. Never resolve a different one after an asynchronous confirmation. */
  nodeId: string;
  engine: RealEngine;
  cloudConfirmed?: boolean;
  /** Only after confirming that the original should be sent to a different computer as a new space. */
  replaceNode?: boolean;
  /** Explicitly send the local original again instead of retrying a retained server capture. */
  newSpace?: boolean;
  allowRemote?: boolean;
}

async function checkEngine(client: ApiClient, engine: EngineName | null, signal?: AbortSignal): Promise<void> {
  if (engine !== 'brush' && engine !== 'gsplat') throw new Error('请选择可用的真实生成方式，手机原片已保留');
  const info = await client.pairingInfo(undefined, signal);
  if (!isOnline() || getClient()?.nodeId !== client.nodeId || info.node_id !== client.nodeId) {
    throw new Error('生成设备已变化，请重新选择');
  }
  if (!availableEngines(info, client.nodeId).includes(engine)) {
    throw new Error(engine === 'brush' ? '这台电脑暂时无法生成 3D，请检查重建组件' : '云端计算暂不可用，请先检查电脑的云端配置');
  }
}

function resetTransfer(): UploadTaskPatch {
  return {
    sha256: null,
    uploadId: null,
    receivedChunks: [],
    sha256Chunks: 0,
    sha256State: null,
    hashedBytes: 0,
    captureId: null,
    jobId: null,
    spaceId: null,
  };
}

/**
 * Only this explicit action can associate a fresh local original with an external computer.
 * Retried reconstruction keeps the *original* capture ID, separate from the current job ID.
 */
export async function submitCapture(id: string, options: SubmitOptions): Promise<void> {
  const { engine, nodeId, cloudConfirmed, replaceNode, newSpace, allowRemote } = options;
  return withTask(id, async task => {
    if (isTransferring(task)) throw new Error('已在上传队列中');
    if (!isStoredCapture(task.fileUri)) throw new Error('请先把原片保存到手机');
    const limit = captureLimit(task);
    if (limit) throw new Error(limit);
    if (engine !== 'brush' && engine !== 'gsplat') throw new Error('演示模式不接收个人录像');
    if (engine === 'gsplat' && !cloudConfirmed) throw new Error('请确认云端处理与算力费用');
    const client = getClient();
    if (!client || !nodeId || nodeId !== client.nodeId || !isOnline()) throw new Error('请连接选中的生成设备');
    // An old receipt with no recorded node must not be replayed against the
    // currently paired computer. A fresh upload requires a separate choice.
    const differentNode = !!(task.nodeId || task.jobId) && task.nodeId !== nodeId;
    if (differentNode && !replaceNode) throw new Error('请选择是否将这段原片传到另一台电脑');
    if (task.status === 'completed' && !differentNode && !newSpace) throw new Error('已提交生成，请稍候查看进度');
    const file = await FileSystem.getInfoAsync(task.fileUri);
    if (!file.exists || file.isDirectory || file.size !== task.totalSize) throw new Error('本机原片缺失或不完整，请先检查备份');
    if (task.jobId && task.spaceId && !differentNode && !newSpace) {
      await checkEngine(client, engine);
      if (current(id) !== task) throw new Error('生成进度已变化，请刷新后重试');
      const captureId = task.captureId ?? task.jobId;
      const source = await client.getSpace(client.localId(task.spaceId)).catch(error => {
        const e = toApiError(error);
        if (e.status === 404 || e.code === 'ERR_NOT_FOUND') return null;
        throw error;
      });
      if (source && (source.capture_id !== captureId || source.raw_sha256 !== task.sha256)) {
        throw new Error('电脑上的原片已变化，请改为上传新空间');
      }
      if (getClient()?.nodeId !== nodeId || current(id) !== task) throw new Error('设备或任务已变化，请重新选择');
      const request = { engine, preset: task.preset };
      const result = source?.publication === 'final'
        ? await client.reconstruct(client.localId(task.spaceId), request)
        : await client.retryCapture(captureId, request);
      if (!result.job_id || result.space_id !== task.spaceId) throw new Error('电脑尚未确认本次生成，请刷新进度');
      await patchTask(id, { captureId, jobId: result.job_id, status: 'completed', engine, error: null });
      notifyArchived(id);
      return;
    }
    // A new upload is revalidated against the actual node immediately before any video is sent.
    const fresh = differentNode || newSpace || task.engine !== engine || !task.uploadId;
    if (allowRemote) allowRemoteOnce.add(id);
    else allowRemoteOnce.delete(id);
    if (engine === 'gsplat') approvedCloud.add(id);
    else approvedCloud.delete(id);
    pauseRequested.delete(id);
    missingRetries.delete(id);
    expiredRetries.delete(id);
    try {
      await patchTask(id, {
        ...(fresh ? resetTransfer() : {}),
        engine, nodeId, status: 'pending', error: null,
      });
    } catch (error) {
      allowRemoteOnce.delete(id);
      approvedCloud.delete(id);
      throw error;
    }
  });
}

// ---------------------------------------------------------------------------
// worker loop
// ---------------------------------------------------------------------------

const approvedCloud = new Set<string>();
const pauseRequested = new Set<string>();
const allowRemoteOnce = new Set<string>();
const activeControllers = new Map<string, AbortController>();
let running = false;
let pumpAgain = false;

/** `error` marker for a user-initiated pause: such tasks are NOT auto-resumed when the node comes back. */
export const MANUAL_PAUSE = '已手动暂停';
/** `error` marker for tasks held while on a remote route with `仅在家中 Wi-Fi 自动上传` enabled. */
export const REMOTE_HOLD = '等待回到家中 Wi-Fi 自动上传';
/** `error` marker for tasks paused due to expired pairing token (not auto-retried until re-paired). */
const AUTH_PAUSE = '配对码已失效，请重新扫码配对';

class PausedError extends Error {}
class HoldError extends Error {}
class RemoteHoldError extends Error {}
class CancelledError extends Error {}
class RetryError extends Error {}

const missingRetries = new Map<string, number>();
const expiredRetries = new Map<string, number>();

let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRetryTimer(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function resetRetryBackoff(): void {
  retryAttempt = 0;
  clearRetryTimer();
}

function hasAutoRetryablePausedTask(): boolean {
  return uploadStore
    .get()
    .tasks.some(
      (t) => t.nodeId === getClient()?.nodeId && t.status === 'paused' && t.error !== MANUAL_PAUSE && t.error !== REMOTE_HOLD && t.error !== AUTH_PAUSE,
    );
}

function scheduleTransientRetry(): void {
  if (retryTimer || !getClient()) return;
  const delay = RETRY_BACKOFF_MS[Math.min(retryAttempt, RETRY_BACKOFF_MS.length - 1)];
  retryAttempt = Math.min(retryAttempt + 1, RETRY_BACKOFF_MS.length - 1);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!getClient()) return;
    void checkNode().then(() => {
      if (isOnline()) void pump();
      else if (hasAutoRetryablePausedTask()) scheduleTransientRetry();
    });
  }, delay);
}

let unmeteredWifi = false;
function canUploadTaskNow(task: UploadTask): boolean {
  if (task.nodeId !== getClient()?.nodeId) return false;
  if (!isOnline()) return false;
  if (isOnHomeNetwork() && (unmeteredWifi || nodeStore.get().activeKind === 'usb')) return true;
  if (!prefsStore.get().wifiOnlyUpload) return true;
  return allowRemoteOnce.has(task.id);
}

function nextRunnable(): UploadTask | undefined {
  const online = isOnline();
  const node = getClient()?.nodeId;
  return uploadStore.get().tasks.find((t) => {
    if (!t.nodeId || t.nodeId !== node || editing.has(t.id)) return false;
    if (t.status === 'hashing' || t.status === 'pending' || t.status === 'uploading' || t.status === 'completing') {
      return true;
    }
    if (t.status === 'paused' && online) {
      if (t.error === MANUAL_PAUSE) return false;
      if (t.error === REMOTE_HOLD) return canUploadTaskNow(t);
      return true;
    }
    return false;
  });
}

export async function pump(): Promise<void> {
  if (running) {
    pumpAgain = true;
    return;
  }
  running = true;
  let keepAwakeHeld = false;
  try {
    do {
      pumpAgain = false;
      for (;;) {
        const task = nextRunnable();
        if (!task) break;
        if (!keepAwakeHeld) {
          keepAwakeHeld = true;
          void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
        }
        uploadStore.set({ activeId: task.id, speedBps: null });
        const keepGoing = await runTask(task.id);
        uploadStore.set({ speedBps: null });
        if (!keepGoing) break;
      }
    } while (pumpAgain && isOnline() && Boolean(nextRunnable()));
  } finally {
    running = false;
    pumpAgain = false;
    uploadStore.set({ activeId: null, speedBps: null });
    if (keepAwakeHeld) {
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    }
  }
}

/** Returns false when the queue should stop (node offline / auth invalid / rate limited). */
async function runTask(id: string): Promise<boolean> {
  const controller = new AbortController();
  activeControllers.set(id, controller);
  const { signal } = controller;
  try {
    const task = current(id);
    if (!task) return true;
    assertNotCancelled(id, signal);
    const file = await FileSystem.getInfoAsync(task.fileUri);
    if (!file.exists || file.isDirectory || (file.size != null && file.size !== task.totalSize)) {
      await patchTask(id, { status: 'failed', error: '本机原片缺失或不完整，请检查备份' });
      return true;
    }
    assertNotCancelled(id, signal);
    const client = getClient();
    if (!client?.nodeId || !isOnline()) throw new PausedError('等待节点连接');
    if (client.nodeId !== task.nodeId || signal.aborted) throw new PausedError('等待原电脑节点');
    if (!canUploadTaskNow(task)) {
      // Park this task on remote routes without blocking other tasks that opted into remote upload.
      await patchTask(id, { status: 'paused', error: REMOTE_HOLD });
      return true;
    }
    await ensureSession(id, client, signal);
    await uploadMissingChunks(id, signal);
    await complete(id, signal);
    allowRemoteOnce.delete(id);
    resetRetryBackoff();
    return true;
  } catch (e) {
    if (e instanceof RetryError) return true;

    if (e instanceof HoldError) {
      if (current(id)) await patchTask(id, { status: 'paused', error: MANUAL_PAUSE });
      return true;
    }
    if (e instanceof RemoteHoldError) {
      if (current(id)) await patchTask(id, { status: 'paused', error: REMOTE_HOLD });
      return true;
    }
    if (e instanceof CancelledError) return true;
    if (e instanceof PausedError) {
      if (current(id)) await patchTask(id, { status: 'paused', error: e.message });
      return false;
    }
    const err = toApiError(e);
    if (err.isAborted || signal.aborted) {
      if (!current(id)) return true;
      if (pauseRequested.has(id)) {
        pauseRequested.delete(id);
        await patchTask(id, { status: 'paused', error: MANUAL_PAUSE });
        return true;
      }
      if (current(id)) await patchTask(id, { status: 'paused', error: '等待节点连接' });
      return false;
    }
    if (err.status === 401 || err.code === 'ERR_UNAUTHORIZED') {
      reportUnauthorized();
      if (current(id)) await patchTask(id, { status: 'paused', error: AUTH_PAUSE });
      return false;
    }
    if (err.status === 429 || err.code === 'ERR_RATE_LIMITED') {
      if (current(id)) await patchTask(id, { status: 'paused', error: '请求过于频繁，稍后自动续传' });
      scheduleTransientRetry();
      return false;
    }
    if (isSessionExpiredError(err)) {
      await patchTask(id, {
        uploadId: null,
        receivedChunks: [],
        sha256: null,
        hashedBytes: 0,
        sha256State: null,
        sha256Chunks: 0,
        status: 'pending',
        error: null,
      });
      const attempts = (expiredRetries.get(id) ?? 0) + 1;
      if (attempts <= 2) {
        expiredRetries.set(id, attempts);
        return true;
      }
      expiredRetries.delete(id);
      console.warn('[upload] session expired repeatedly', err.code, err.status, err.message);
      await patchTask(id, { status: 'failed', error: err.message || '上传会话已过期，请稍后重试' });
      return true;
    }
    if (err.isNetwork || RETRIABLE_HTTP.has(err.status)) {
      await patchTask(id, {
        status: 'paused',
        error: err.isNetwork ? '网络中断，恢复后自动续传' : '电脑暂时不可用，稍后自动续传',
      });
      scheduleTransientRetry();
      if (err.isNetwork) void checkNode();
      return false;
    }
    // Card-facing text stays human; the raw error code goes to the dev log only.
    console.warn('[upload] failed', err.code, err.status, err.message);
    await patchTask(id, { status: 'failed', error: err.message || '上传失败，请稍后重试' });
    return true;
  } finally {
    if (activeControllers.get(id) === controller) activeControllers.delete(id);
    pauseRequested.delete(id);
  }
}

function assertNotCancelled(id: string, signal?: AbortSignal): void {
  if (!current(id)) throw new CancelledError('missing');
  if (pauseRequested.has(id)) {
    pauseRequested.delete(id);
    throw new HoldError(MANUAL_PAUSE);
  }
  if (signal?.aborted) {
    throw new PausedError('等待节点连接');
  }
}

async function ensureSession(id: string, client: ApiClient, signal: AbortSignal): Promise<void> {
  const task = current(id);
  if (!task) throw new CancelledError('missing');
  if (task.uploadId) {
    try {
      const st = await client.uploadStatus(task.uploadId, signal);
      assertNotCancelled(id, signal);
      if ((st.upload_id && st.upload_id !== task.uploadId) || (st.total_size && st.total_size !== task.totalSize)) {
        throw new Error('电脑返回了另一段录像的会话，请取消上传后重新选择');
      }
      if (st.status === 'completed') {
        // A lost receipt can predate the final hash checkpoint. This branch must never
        // upload bytes or allocate more compute: hash locally and replay only /complete.
        await patchTask(id, {
          receivedChunks: Array.from({ length: task.totalChunks }, (_, index) => index),
          status: 'completing',
        });
        return;
      }
      if (st.status === 'uploading') {
        await requireTransferPermission(task, client, signal);
        if (st.chunk_size !== task.chunkSize || st.total_chunks !== task.totalChunks)
          throw new Error('续传分片设置已变化，请取消上传后重新选择');
        await patchTask(id, { status: 'uploading', receivedChunks: st.received_chunks, error: null });
        return;
      }
      if (st.status !== 'expired') throw new Error('电脑未确认原上传状态，稍后重试');
    } catch (e) {
      if (!isSessionExpiredError(toApiError(e))) throw e;
    }
    // Clear only an explicitly expired session. A network failure never erases progress.
    await patchTask(id, { ...resetTransfer(), error: null });
  }
  await requireTransferPermission(task, client, signal);
  const res = await client.initUpload(
    {
      filename: task.filename,
      total_size: task.totalSize,
      chunk_size: task.chunkSize,
      sha256: null,
      title: task.title,
      captured_at: task.capturedAt,
      location: task.location,
      include_embedded_location: false,
      extract_audio: task.extractAudio,
      preset: task.preset,
      engine: task.engine,
      duration_sec: task.durationSec || null,
    },
    signal,
  );
  if (!res.upload_id || !Number.isSafeInteger(res.chunk_size) || res.chunk_size < UPLOAD_LIMITS.minChunkSize ||
    res.chunk_size > UPLOAD_LIMITS.maxChunkSize || Math.ceil(task.totalSize / res.chunk_size) !== res.total_chunks) {
    throw new Error('电脑未返回有效的分片设置，请稍后重试');
  }
  await patchTask(id, {
    ...resetTransfer(),
    uploadId: res.upload_id,
    chunkSize: res.chunk_size,
    totalChunks: res.total_chunks,
    receivedChunks: res.received_chunks,
    status: 'uploading',
    error: res.warnings.includes('VIDEO_TOO_SHORT') ? '视频短于 10 秒，生成效果可能受影响' : null,
  });
}

async function requireTransferPermission(task: UploadTask, client: ApiClient, signal: AbortSignal): Promise<void> {
  if (!isStoredCapture(task.fileUri)) throw new Error('请先将原片保存到手机');
  const limit = captureLimit(task);
  if (limit) throw new Error(limit);
  if (task.engine === 'gsplat' && !approvedCloud.has(task.id)) throw new HoldError(MANUAL_PAUSE);
  await checkEngine(client, task.engine, signal);
  assertNotCancelled(task.id, signal);
  if (!canUploadTaskNow(task)) throw new RemoteHoldError();
}

function canResumeHasher(task: UploadTask): Sha256 | null {
  if (!task.sha256State || task.sha256Chunks <= 0 || task.chunkSize % 64 !== 0) return null;
  if (task.sha256Chunks > task.totalChunks) return null;
  const restored = Sha256.importState(task.sha256State);
  if (!restored || restored.bytesHashed !== task.sha256Chunks * task.chunkSize) return null;
  const received = new Set(task.receivedChunks);
  for (let i = 0; i < task.sha256Chunks; i += 1) {
    if (!received.has(i)) return null;
  }
  return restored;
}

/**
 * Walks chunks 0..N-1 in order. Missing chunks are read once (512 KiB slices), hashed and PUT;
 * chunks the node already has are skipped in O(1) when covered by the persisted SHA-256 checkpoint,
 * or hashed once if beyond the checkpoint. If the full-file hash is already known, received chunks
 * are skipped entirely.
 */
async function uploadMissingChunks(id: string, signal: AbortSignal): Promise<void> {
  const task = current(id);
  if (!task?.uploadId) throw new Error('上传会话缺失');
  const uploadId = task.uploadId;
  let hasher: Sha256 | null = null;
  let hashedUpToChunk = 0;
  if (!task.sha256) {
    const resumed = canResumeHasher(task);
    if (resumed) {
      hasher = resumed;
      hashedUpToChunk = task.sha256Chunks;
    } else {
      hasher = new Sha256();
      hashedUpToChunk = 0;
    }
  }
  let buffer: Uint8Array | null = null;
  const samples: Array<{ at: number; bytes: number }> = [{ at: Date.now(), bytes: 0 }];
  let sentSinceStart = 0;

  for (let index = 0; index < task.totalChunks; index += 1) {
    assertNotCancelled(id, signal);
    const live = current(id);
    if (!live) throw new CancelledError('missing');
    const position = index * live.chunkSize;
    const length = Math.min(live.chunkSize, live.totalSize - position);
    if (length <= 0) break;
    if (live.receivedChunks.includes(index)) {
      if (hasher && index >= hashedUpToChunk) {
        await streamRange(id, live.fileUri, position, length, hasher, null, signal);
        hashedUpToChunk = index + 1;
        const cp = hasher.exportState();
        if (cp) {
          await patchTask(id, {
            sha256State: cp,
            sha256Chunks: hashedUpToChunk,
            hashedBytes: hasher.bytesHashed,
          });
        }
      }
      continue;
    }
    // Re-read the active endpoint and home-Wi-Fi policy before every chunk so LAN<->remote
    // failover switches seamlessly and leaving home Wi-Fi parks the task when wifiOnlyUpload is on.
    const liveClient = getClient();
    if (!liveClient || !isOnline()) throw new PausedError('等待节点连接');
    if (!canUploadTaskNow(live)) throw new RemoteHoldError();

    if (!buffer || buffer.length !== length) buffer = new Uint8Array(length);
    const shouldFeedHasher = hasher !== null && index >= hashedUpToChunk;
    await streamRange(id, live.fileUri, position, length, shouldFeedHasher ? hasher : null, buffer, signal);
    const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, buffer);
    assertNotCancelled(id, signal);
    if (!canUploadTaskNow(live)) throw new RemoteHoldError();
    const res = await liveClient.uploadChunk(uploadId, index, buffer, bytesToHex(new Uint8Array(digest)), signal);
    resetRetryBackoff();

    // Update sliding-window upload speed.
    const now = Date.now();
    sentSinceStart += length;
    samples.push({ at: now, bytes: sentSinceStart });
    while (samples.length > 2 && now - samples[0].at > SPEED_WINDOW_MS) samples.shift();
    const oldest = samples[0];
    const dtMs = now - oldest.at;
    if (dtMs >= 300 && sentSinceStart > oldest.bytes) {
      uploadStore.set({ speedBps: ((sentSinceStart - oldest.bytes) * 1000) / dtMs });
    }

    const patch: UploadTaskPatch = { receivedChunks: res.received_chunks, status: 'uploading' };
    if (shouldFeedHasher && hasher) {
      hashedUpToChunk = index + 1;
      const cp = hasher.exportState();
      if (cp) {
        patch.sha256State = cp;
        patch.sha256Chunks = hashedUpToChunk;
        patch.hashedBytes = hasher.bytesHashed;
      }
    }
    await patchTask(id, patch);
  }
  if (hasher) {
    await patchTask(id, {
      sha256: hasher.digestHex(),
      hashedBytes: task.totalSize,
      sha256State: null,
      sha256Chunks: 0,
    });
  }
}

async function complete(id: string, signal: AbortSignal): Promise<void> {
  const task = current(id);
  if (!task?.uploadId || !task.sha256) throw new Error('上传会话缺失');
  const liveClient = getClient();
  if (!liveClient || !isOnline()) throw new PausedError('等待节点连接');
  if (!canUploadTaskNow(task)) throw new RemoteHoldError();
  await patchTask(id, { status: 'completing' });
  try {
    const res = await liveClient.completeUpload(task.uploadId, task.sha256, signal);
    if (res?.upload_id !== task.uploadId || res.sha256 !== task.sha256 || !res.job_id || !res.space_id)
      throw new Error('电脑回执与本地录像不一致，原片已保留');
    if (!res.archived && res.status !== 'UNAVAILABLE')
      throw new Error('未确认电脑原片归档，手机录像已保留。请更新或检查电脑节点');
    const needsRecovery = res.status === 'RECOVERY_REQUIRED' || res.status === 'UNAVAILABLE' ||
      res.status === 'FAILED' || res.status === 'CANCELLED';
    await patchTask(id, {
      status: needsRecovery ? 'retained' : 'completed',
      jobId: res.active_job_id || res.job_id,
      captureId: res.job_id,
      spaceId: res.space_id,
      error: res.status === 'UNAVAILABLE' ? '电脑上的原片不可用，可重新上传手机原片' :
        needsRecovery ? '原片已保留，打开后可重新生成' : null,
    });
    missingRetries.delete(id);
    expiredRetries.delete(id);
    approvedCloud.delete(id);
    notifyArchived(id);
  } catch (e) {
    const err = toApiError(e);
    const attempts = (missingRetries.get(id) ?? 0) + 1;
    if (err.code === 'ERR_MISSING_CHUNKS' && attempts <= 3) {
      // Re-sync the received set from the Worker (ensureSession) and upload the gaps.
      missingRetries.set(id, attempts);
      await patchTask(id, { status: 'pending' });
      throw new RetryError('补传缺失分片');
    }
    if (err.code === 'ERR_CHECKSUM_MISMATCH') {
      // Never re-send a hash or reuse a corrupt upload session: force a clean fresh upload on retry.
      await patchTask(id, {
        uploadId: null,
        receivedChunks: [],
        sha256: null,
        hashedBytes: 0,
        sha256State: null,
        sha256Chunks: 0,
      });
    }
    throw err;
  }
}

/** Pause a transfer without deleting the original or forgetting accepted chunks. */
export async function pauseTask(id: string): Promise<void> {
  const task = current(id);
  if (!task || task.status === 'completing' || (!isTransferring(task) && task.status !== 'paused')) return;
  allowRemoteOnce.delete(id);
  approvedCloud.delete(id);
  const active = activeControllers.get(id);
  if (active) {
    pauseRequested.add(id);
    active.abort();
  } else {
    await withTask(id, () => patchTask(id, { status: 'paused', error: MANUAL_PAUSE }));
  }
}

/** A direct resume is allowed only for a previously approved local-computer transfer. */
export async function resumeTask(id: string, allowRemote = false): Promise<void> {
  const task = current(id);
  if (!task || (task.status !== 'paused' && task.status !== 'failed')) return;
  if (!task.nodeId || task.engine !== 'brush') throw new Error('请打开原片，确认生成方式');
  await submitCapture(id, { engine: 'brush', nodeId: task.nodeId, allowRemote });
}

/** Only abandon this exact incomplete session, never an original or a submitted job.
 * Offline and older Workers will sweep their own expired chunks. */
async function abandonUpload(task: UploadTask): Promise<void> {
  if (!task.uploadId || !task.nodeId || task.jobId || task.captureId || task.spaceId ||
      (task.status !== 'paused' && task.status !== 'failed')) return;
  const client = getClient();
  if (!isOnline() || client?.nodeId !== task.nodeId) return;
  try {
    await client.cancelUpload(task.uploadId);
  } catch (error) {
    if (toApiError(error).status === 409)
      throw new Error('原片已进入归档流程，请先核对电脑上的生成进度');
    // The phone is authoritative for the local take. A failed cleanup request
    // must not require keeping an old connection or queue entry indefinitely.
  }
}

/** Drop the pending transfer, never the source recording. Previously confirmed jobs are independent. */
export async function cancelTask(id: string): Promise<void> {
  await withTask(id, async task => {
    if (task.jobId || task.captureId || task.spaceId || task.status === 'completed' || task.status === 'archived')
      throw new Error('已提交生成，不能作为未完成上传取消');
    if (isTransferring(task)) throw new Error('请先暂停上传');
    await abandonUpload(task);
    allowRemoteOnce.delete(id);
    approvedCloud.delete(id);
    pauseRequested.delete(id);
    missingRetries.delete(id);
    expiredRetries.delete(id);
    await patchTask(id, { ...resetTransfer(), status: 'local', nodeId: null, engine: null, error: null });
  });
}

/** Only reached through a separate user-confirmed "删除手机原片" action. */
export async function removeTask(id: string): Promise<void> {
  await withTask(id, async task => {
    if (isTransferring(task)) throw new Error('请先暂停上传');
    await abandonUpload(task);
    allowRemoteOnce.delete(id);
    approvedCloud.delete(id);
    missingRetries.delete(id);
    expiredRetries.delete(id);
    await deleteStoredCapture(task.fileUri);
    await deleteUploadTask(id);
    uploadStore.set((prev) => ({ tasks: prev.tasks.filter((t) => t.id !== id) }));
  });
}

export async function retainTasksForJob(client: ApiClient, jobId: string): Promise<void> {
  for (const task of uploadStore.get().tasks) {
    if (task.nodeId === client.nodeId && task.jobId === jobId && task.status === 'completed' && !editing.has(task.id)) {
      await patchTask(task.id, { status: 'retained', error: '原片仍在手机，打开后可重试或导出' });
    }
  }
}

/**
 * A successful proof retires the transfer, not the local original. Even a real final publication
 * can be too large, not downloaded yet, or inaccessible with the computer disconnected.
 */
export async function releaseTasksForSpace(client: ApiClient, spaceId: string): Promise<void> {
  const tasks = uploadStore.get().tasks.filter(t =>
    t.nodeId === client.nodeId && t.spaceId === spaceId &&
    (t.status === 'completed' || t.status === 'retained') && t.uploadId && t.jobId && t.sha256,
  );
  if (!tasks.length) return;
  const localId = client.localId(spaceId);
  const proof = await client.cacheProof(localId, true);
  if (proof.publication !== 'final' || proof.space_id !== spaceId || !proof.model_sha256 ||
    proof.engine === 'mock' || getClient()?.nodeId !== client.nodeId) throw new Error('尚未确认真实模型');
  // Older nodes do not report the reconstruction engine in their cache proof. Cross-check the
  // same generation rather than accepting a mock scene or treating an older model as a new result.
  const legacy = !proof.engine ? await client.getSpace(localId) : null;
  if (legacy && (legacy.model_sha256 !== proof.model_sha256 || legacy.capture_id !== proof.capture_id ||
    legacy.raw_sha256 !== proof.raw_sha256 || legacy.publication !== 'final')) throw new Error('电脑上的空间已更新，请重新核实');
  const engine = proof.engine ?? legacy?.reconstruction.engine;
  if (engine !== 'brush' && engine !== 'gsplat') throw new Error('演示模型不能作为正式空间');
  const finished = proof.completed_job_id ?? legacy?.completed_job_id;
  for (const t of tasks) {
    if (proof.raw_sha256 !== t.sha256 || proof.capture_id !== (t.captureId ?? t.jobId))
      throw new Error('电脑原片与本机记录不一致');
    // A desktop can retry an original attempt while the phone is offline. A later phone
    // re-computation, however, must be acknowledged by its own job, never the previous version.
    const desktopRetry = t.status === 'retained' && (!t.captureId || t.captureId === t.jobId);
    const requestedRetry = !!t.captureId && t.captureId !== t.jobId;
    if ((requestedRetry && !finished) || (finished && finished !== t.jobId && !desktopRetry))
      throw new Error('本次重建尚未确认');
    const live = current(t.id);
    if (!live || editing.has(t.id) || live.uploadId !== t.uploadId || live.jobId !== t.jobId ||
        live.nodeId !== client.nodeId || client.nodeId !== getClient()?.nodeId) continue;
    await patchTask(t.id, {
      status: 'archived', captureId: t.captureId ?? t.jobId, jobId: finished ?? t.jobId, engine,
      error: proof.partial || legacy?.reconstruction.partial ? '仅生成了部分空间，原片仍保留在手机' : null,
    });
  }
}

let initializing: Promise<void> | null = null;

const checkingLegacy = new Set<string>();

/** Older completed rows predate node_id. Check only the opaque upload ID via
 * GET, then verify every receipt field locally. No completion POST or media
 * bytes are sent and a missing/ambiguous receipt remains unbound. */
export async function reconcileLegacyUploads(): Promise<void> {
  const client = getClient();
  const nodeId = client?.nodeId;
  if (!client || !nodeId || !isOnline() || checkingLegacy.has(nodeId)) return;
  checkingLegacy.add(nodeId);
  let lastBound: string | undefined;
  try {
    for (const candidate of uploadStore.get().tasks) {
      if (!isOnline() || getClient()?.nodeId !== nodeId) return;
      if (candidate.nodeId || candidate.status !== 'completed' || !candidate.uploadId || !candidate.jobId ||
          !candidate.spaceId || !candidate.sha256 || editing.has(candidate.id)) continue;
      try {
        const proof = await client.uploadReceipt(candidate.uploadId);
        if (proof.archived !== true || proof.status === 'UNAVAILABLE' || proof.upload_id !== candidate.uploadId ||
            proof.space_id !== candidate.spaceId || proof.job_id !== (candidate.captureId ?? candidate.jobId) ||
            proof.sha256 !== candidate.sha256) continue;
        const recover = proof.status === 'RECOVERY_REQUIRED' || proof.status === 'FAILED' || proof.status === 'CANCELLED';
        await withTask(candidate.id, async live => {
          if (live !== candidate || !isOnline() || getClient()?.nodeId !== nodeId) return;
          await patchTask(live.id, {
            nodeId, captureId: proof.job_id, jobId: proof.active_job_id ?? live.jobId,
            status: recover ? 'retained' : 'completed',
            error: recover ? '原片已保留，打开后可重新生成' : null,
          });
          lastBound = live.id;
        });
      } catch (e) {
        if (toApiError(e).status !== 404) return;
      }
    }
  } finally {
    checkingLegacy.delete(nodeId);
    // The job observer refreshes the entire queue. Coalesce a batch of old
    // receipts to avoid starting one full polling cycle per original.
    if (lastBound && isOnline() && getClient()?.nodeId === nodeId) notifyArchived(lastBound);
  }
}

export function initUploadQueue(): Promise<void> {
  if (!initializing) {
    initializing = startQueue().catch(error => {
      initializing = null;
      throw error;
    });
  }
  return initializing;
}

async function startQueue(): Promise<void> {
  const tasks: UploadTask[] = [];
  for (const task of await listUploadTasks()) {
    if (task.status === 'cancelled') {
      await deleteUploadTask(task.id);
      continue;
    }
    if (isTransferring(task) || task.status === 'paused') {
      // Preview 2 unbound tasks could silently bind to the next paired computer. Migration
      // and orphan recovery never constitute permission to send video to a new destination.
      if (!task.nodeId && !(task.status === 'paused' && task.error === MANUAL_PAUSE)) {
        Object.assign(task, { status: 'local', engine: null, error: null });
        await updateUploadTask(task.id, { status: 'local', engine: null, error: null });
      } else if (task.status === 'uploading' || task.status === 'hashing') {
        task.status = 'pending';
      }
    }
    tasks.push(task);
  }
  uploadStore.set({ tasks: await recoverCaptures(tasks, MANUAL_PAUSE) });
  NetInfo.addEventListener(state => {
    const previous = unmeteredWifi;
    unmeteredWifi = state.type === 'wifi' && !!state.isConnected && state.details?.isConnectionExpensive === false;
    if (unmeteredWifi && !previous) void pump();
  });
  onNodeOnline(() => {
    resetRetryBackoff();
    void pump();
    void reconcileLegacyUploads();
  });
  onNodeUnpair(() => {
    resetRetryBackoff();
    allowRemoteOnce.clear();
    approvedCloud.clear();
    for (const ctrl of activeControllers.values()) ctrl.abort();
  });
  onNodeHealthy(({ becameOnline, endpointChanged }) => {
    if (!hasAutoRetryablePausedTask()) return;
    if (becameOnline || endpointChanged) {
      resetRetryBackoff();
      void pump();
    } else if (!retryTimer) {
      void pump();
    }
  });
  let lastWifiOnly = prefsStore.get().wifiOnlyUpload;
  prefsStore.subscribe(() => {
    const next = prefsStore.get().wifiOnlyUpload;
    if (lastWifiOnly && !next) void pump();
    lastWifiOnly = next;
  });
}
