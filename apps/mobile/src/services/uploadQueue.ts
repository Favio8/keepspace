/**
 * Resumable 5 MiB chunked uploader (docs/CONTRACTS.md §2.3, PRD AC-04).
 *
 * Lifecycle of one task (persisted in SQLite `upload_tasks`, so it survives app kills):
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
import {
  deleteUploadTask,
  insertUploadTask,
  listUploadTasks,
  updateUploadTask,
  setSetting,
  deleteSetting,
  temporaryTakes,
  type UploadTaskPatch,
} from '../storage/database';
import { UPLOAD_LIMITS, type CapturePreset, type EngineName, type SpaceLocation } from '../types/contracts';
import type { UploadTask } from '../types/local';
import { bytesToHex, decodeBase64Into } from '../utils/base64';
import { isoWithOffset } from '../utils/format';
import { uuid } from '../utils/ids';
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

const CAPTURE_DIR = `${FileSystem.documentDirectory ?? 'file:///'}captures/`;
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
  if (task.status === 'completed') return 100;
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

async function deleteCapture(task: Pick<UploadTask, 'fileUri'>): Promise<void> {
  await FileSystem.deleteAsync(task.fileUri, { idempotent: true }).catch(() => undefined);
}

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
// enqueue
// ---------------------------------------------------------------------------

export interface EnqueueParams {
  sourceUri: string;
  title: string;
  capturedAt: string;
  location: SpaceLocation | null;
  extractAudio: boolean;
  preset: CapturePreset;
  /** null = follow the node's default engine. */
  engine?: EngineName | null;
  durationSec: number;
  recovered?: boolean;
}

export async function persistTake(uri: string): Promise<string> {
  if (uri.startsWith(CAPTURE_DIR)) return uri;
  // Persist the camera handoff before any fallible copy. Cache files may be
  // reclaimed by Android, so a failed handoff must remain visible to the user.
  await setSetting('temporary-take:' + uri, uri).catch(() => undefined);
  await FileSystem.makeDirectoryAsync(CAPTURE_DIR, { intermediates: true });
  const dest = `${CAPTURE_DIR}${uuid()}.mp4`;
  try {
    await FileSystem.moveAsync({ from: uri, to: dest });
  } catch {
    const tmp = dest + '.part';
    await FileSystem.copyAsync({ from: uri, to: tmp });
    const [before, copy] = await Promise.all([FileSystem.getInfoAsync(uri), FileSystem.getInfoAsync(tmp)]);
    if (!before.exists || before.isDirectory || !copy.exists || copy.isDirectory || before.size !== copy.size)
      throw new Error('保存录像失败，原始文件已保留');
    await FileSystem.moveAsync({ from: tmp, to: dest });
    await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
  }
  await forgetTemporaryTake(uri);
  return dest;
}

export async function forgetTemporaryTake(uri: string): Promise<void> {
  await deleteSetting('temporary-take:' + uri).catch(() => undefined);
}

export async function enqueueCapture(params: EnqueueParams): Promise<UploadTask> {
  let temporary = false;
  const fileUri = await persistTake(params.sourceUri).catch(error => {
    if (!params.recovered) throw error;
    temporary = true;
    return params.sourceUri;
  });
  const id = temporary ? uuid() : fileUri.slice(fileUri.lastIndexOf('/') + 1, -4);
  const stat = await FileSystem.getInfoAsync(fileUri);
  const totalSize = stat.exists && !stat.isDirectory ? stat.size : 0;
  if (totalSize <= 0) {
    await FileSystem.deleteAsync(fileUri, { idempotent: true });
    throw new Error('录制文件为空，请重新拍摄');
  }
  const oversized = totalSize > UPLOAD_LIMITS.maxTotalSize;
  const chunkSize = UPLOAD_LIMITS.defaultChunkSize;
  const now = new Date().toISOString();
  const task: UploadTask = {
    id,
    fileUri,
    nodeId: params.recovered ? null : getClient()?.nodeId ?? null,
    filename: 'capture.mp4',
    totalSize,
    chunkSize,
    sha256: null,
    title: params.title,
    capturedAt: params.capturedAt || isoWithOffset(),
    location: params.location,
    extractAudio: params.extractAudio,
    preset: params.preset,
    engine: params.engine ?? null,
    durationSec: Math.round(params.durationSec * 10) / 10,
    uploadId: null,
    totalChunks: Math.ceil(totalSize / chunkSize),
    receivedChunks: [],
    hashedBytes: 0,
    sha256State: null,
    sha256Chunks: 0,
    status: temporary ? 'retained' : oversized ? 'failed' : params.recovered ? 'paused' : 'pending',
    jobId: null,
    spaceId: null,
    error: temporary ? '录像仍在临时目录，请立即导出原片' :
      oversized ? '原片已保留，超过 2 GiB，请导出后裁剪' : params.recovered ? MANUAL_PAUSE : null,
    createdAt: now,
    updatedAt: now,
  };
  await insertUploadTask(task).catch(async (e: unknown) => {
    // Never move a durable recording back into an OS-managed cache after SQLite fails.
    if (fileUri !== params.sourceUri) throw new Error('原片已保存在手机，重启后可在待恢复录像中继续');
    throw e;
  });
  if (temporary) await forgetTemporaryTake(fileUri);
  uploadStore.set((prev) => ({ tasks: [...prev.tasks, task] }));
  if (!params.recovered) void pump();
  return task;
}

// ---------------------------------------------------------------------------
// worker loop
// ---------------------------------------------------------------------------

const cancelled = new Set<string>();
const pauseRequested = new Set<string>();
const allowRemoteOnce = new Set<string>();
const activeControllers = new Map<string, AbortController>();
/** Captures whose deletion was requested via `removeTask` while `runTask` was still reading the file. */
const pendingDeletes = new Map<string, string>();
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
      (t) => t.status === 'paused' && t.error !== MANUAL_PAUSE && t.error !== REMOTE_HOLD && t.error !== AUTH_PAUSE,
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
    if (t.nodeId && t.nodeId !== node) return false;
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
    let task = current(id);
    if (!task) return true;
    assertNotCancelled(id, signal);
    if (!(await FileSystem.getInfoAsync(task.fileUri)).exists) {
      await patchTask(id, { status: 'failed', error: '本地录像已不存在，请重新拍摄' });
      return true;
    }
    const client = getClient();
    if (!client?.nodeId || !isOnline()) throw new PausedError('等待节点连接');
    if (!task.nodeId) {
      await patchTask(id, { nodeId: client.nodeId });
      task = current(id);
      if (!task) return true;
    }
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
    if (e instanceof CancelledError) {
      await markCancelled(id);
      return true;
    }
    if (e instanceof PausedError) {
      if (current(id)) await patchTask(id, { status: 'paused', error: e.message });
      return false;
    }
    const err = toApiError(e);
    if (err.isAborted || signal.aborted) {
      if (cancelled.has(id) || !current(id)) {
        cancelled.delete(id);
        pauseRequested.delete(id);
        await markCancelled(id);
        return true;
      }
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
    const deferredUri = pendingDeletes.get(id);
    if (deferredUri !== undefined) {
      pendingDeletes.delete(id);
      await deleteCapture({ fileUri: deferredUri });
    }
  }
}

function assertNotCancelled(id: string, signal?: AbortSignal): void {
  if (cancelled.has(id)) {
    cancelled.delete(id);
    pauseRequested.delete(id);
    throw new CancelledError('cancelled');
  }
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
      if (st.status === 'completed') {
        if (!task.sha256) throw new Error('缺少文件校验信息，录像已保留');
        await patchTask(id, { receivedChunks: st.received_chunks, status: 'completing' });
        return;
      }
      if (st.status === 'uploading') {
        await patchTask(id, {
          status: task.status === 'completing' ? 'completing' : 'uploading',
          chunkSize: st.chunk_size,
          totalChunks: st.total_chunks,
          receivedChunks: st.received_chunks,
          error: null,
        });
        return;
      }
      // 'expired': clear stale session state and fall through to start a fresh session.
      await patchTask(id, {
        uploadId: null,
        receivedChunks: [],
        sha256: null,
        hashedBytes: 0,
        sha256State: null,
        sha256Chunks: 0,
        error: null,
      });
    } catch (e) {

      const err = toApiError(e);
      if (!isSessionExpiredError(err)) throw err;
      // Session expired or gone on the Worker: clear stale state and start a fresh one below.
      await patchTask(id, {
        uploadId: null,
        receivedChunks: [],
        sha256: null,
        hashedBytes: 0,
        sha256State: null,
        sha256Chunks: 0,
        error: null,
      });
    }
  }
  const res = await client.initUpload(
    {
      filename: task.filename,
      total_size: task.totalSize,
      chunk_size: task.chunkSize,
      // Single-pass upload: the full-file hash is computed while streaming and sent on /complete.
      sha256: null,
      title: task.title,
      captured_at: task.capturedAt,
      location: task.location,
      extract_audio: task.extractAudio,
      preset: task.preset,
      engine: task.engine,
      duration_sec: task.durationSec,
    },
    signal,
  );
  await patchTask(id, {
    uploadId: res.upload_id,
    chunkSize: res.chunk_size,
    totalChunks: res.total_chunks,
    receivedChunks: res.received_chunks,
    sha256: null,
    hashedBytes: 0,
    sha256State: null,
    sha256Chunks: 0,
    status: 'uploading',
    error: res.warnings.includes('VIDEO_TOO_SHORT') ? '视频短于 10 秒，生成效果可能受影响' : null,
  });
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
    if (!res?.archived || res.upload_id !== task.uploadId || res.sha256 !== task.sha256 || !res.job_id || !res.space_id)
      throw new Error('未确认电脑原片归档，手机录像已保留。请更新或检查电脑节点');
    await patchTask(id, { status: 'completed', jobId: res.job_id, spaceId: res.space_id, error: null });
    missingRetries.delete(id);
    expiredRetries.delete(id);
    // Cleanup is deferred to releaseTasksForSpace after verifying the final model and original.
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

async function markCancelled(id: string): Promise<void> {
  const task = current(id);
  missingRetries.delete(id);
  expiredRetries.delete(id);
  if (!task) return;
  await patchTask(id, { status: 'cancelled', error: null });
  await deleteCapture(task);
}

// ---------------------------------------------------------------------------
// user actions
// ---------------------------------------------------------------------------

/**
 * User-initiated pause. Aborts any in-flight HTTP chunk immediately, then parks the task as
 * `paused` with the MANUAL_PAUSE marker; received chunks and the upload session are kept, so
 * resume continues from the next missing chunk.
 */
export async function pauseTask(id: string): Promise<void> {
  const task = current(id);
  if (!task || task.status === 'completing' || task.status === 'completed') return;
  allowRemoteOnce.delete(id);
  if (uploadStore.get().activeId === id || activeControllers.has(id)) {
    pauseRequested.add(id);
    activeControllers.get(id)?.abort();
  } else if (task.status === 'hashing' || task.status === 'pending' || task.status === 'uploading' || task.status === 'paused') {
    await patchTask(id, { status: 'paused', error: MANUAL_PAUSE });
  }
}

export async function resumeTask(id: string): Promise<void> {
  const task = current(id);
  if (!task || task.totalSize > UPLOAD_LIMITS.maxTotalSize || task.status === 'cancelled') return; // cancelled = discarded, the video is gone
  pauseRequested.delete(id);
  missingRetries.delete(id);
  expiredRetries.delete(id);
  if (task.nodeId && getClient()?.nodeId !== task.nodeId) return;
  if (task.status === 'failed' || task.status === 'paused') {
    // Keep uploadId + receivedChunks: ensureSession() probes GET /api/uploads/{id} and continues
    // from the node's received set (or clears session state & opens a fresh session if expired).
    await patchTask(id, { status: 'pending', error: null });
  }
  await checkNode();
  void pump();
}

/** One-time per-task override to upload immediately over a remote route (Tailscale / Tunnel). */
export async function uploadNowRemote(id: string): Promise<void> {
  const task = current(id);
  if (!task || task.totalSize > UPLOAD_LIMITS.maxTotalSize || (task.nodeId && task.nodeId !== getClient()?.nodeId) ||
      task.status === 'cancelled' || task.status === 'completed') return;
  pauseRequested.delete(id);
  missingRetries.delete(id);
  expiredRetries.delete(id);
  allowRemoteOnce.add(id);
  if (task.status === 'paused' || task.status === 'failed') {
    await patchTask(id, { status: 'pending', error: null });
  }
  if (!isOnline()) await checkNode();
  void pump();
}

export async function cancelTask(id: string): Promise<void> {
  const task = current(id);
  if (!task) return;
  allowRemoteOnce.delete(id);
  if (uploadStore.get().activeId === id || activeControllers.has(id)) {
    cancelled.add(id);
    activeControllers.get(id)?.abort();
  } else {
    await markCancelled(id);
  }
}

export async function removeTask(id: string): Promise<void> {
  const task = current(id);
  allowRemoteOnce.delete(id);
  missingRetries.delete(id);
  expiredRetries.delete(id);
  const isActive = uploadStore.get().activeId === id || activeControllers.has(id);
  if (isActive) {
    cancelled.add(id);
    if (task) pendingDeletes.set(id, task.fileUri);
    activeControllers.get(id)?.abort();
  }
  await deleteUploadTask(id);
  if (task && !isActive) await deleteCapture(task);
  uploadStore.set((prev) => ({ tasks: prev.tasks.filter((t) => t.id !== id) }));
}

export async function retainTasksForJob(client: ApiClient, jobId: string): Promise<void> {
  for (const task of uploadStore.get().tasks) {
    if (task.nodeId === client.nodeId && task.jobId === jobId && task.status === 'completed') {
      await patchTask(task.id, { status: 'retained', error: '正式模型尚未确认，可导出原片或在电脑上恢复生成' });
    }
  }
}

/** A retry gets a new job ID, but the stable capture ID remains the original receipt ID. */
export async function releaseTasksForSpace(client: ApiClient, spaceId: string): Promise<void> {
  const tasks = uploadStore
    .get()
    .tasks.filter(
      (t) =>
        t.nodeId === client.nodeId &&
        t.spaceId === spaceId &&
        (t.status === 'completed' || t.status === 'retained') &&
        t.uploadId &&
        t.jobId &&
        t.sha256,
    );
  if (!tasks.length) return;
  const proof = await client.cacheProof(client.localId(spaceId), true);
  if (
    proof.publication !== 'final' ||
    proof.space_id !== spaceId ||
    !proof.model_sha256 ||
    getClient()?.nodeId !== client.nodeId
  )
    throw new Error('尚未确认正式模型');
  for (const t of tasks) {
    if (proof.raw_sha256 !== t.sha256 || proof.capture_id !== t.jobId) throw new Error('电脑原片与本机记录不一致');
    if (current(t.id)?.uploadId === t.uploadId) await removeTask(t.id);
  }
}

/** A crash between moving the take and committing SQLite must never destroy an original. */
async function recoverOrphanCaptures(tasks: UploadTask[]): Promise<void> {
  for (const uri of await temporaryTakes()) {
    try {
      if (tasks.some((t) => t.fileUri === uri)) {
        await forgetTemporaryTake(uri);
        continue;
      }
      const file = await FileSystem.getInfoAsync(uri);
      if (file.exists && !file.isDirectory && file.size) {
        await enqueueCapture({
          sourceUri: uri,
          title: '待恢复录像',
          capturedAt: isoWithOffset(),
          extractAudio: false,
          preset: 'balanced',
          durationSec: 0,
          location: null,
          recovered: true,
        });
      } else await forgetTemporaryTake(uri);
    } catch {
      // Leave the handoff record in place for the next launch.
    }
  }
  const info = await FileSystem.getInfoAsync(CAPTURE_DIR);
  if (!info.exists || !info.isDirectory) return;
  const known = new Set([...tasks, ...uploadStore.get().tasks].map((t) => t.fileUri));
  for (const name of await FileSystem.readDirectoryAsync(CAPTURE_DIR)) {
    const uri = CAPTURE_DIR + name;
    if (known.has(uri) || !/^[a-zA-Z0-9_-]+\.mp4$/i.test(name)) continue;
    const stat = await FileSystem.getInfoAsync(uri);
    if (!stat.exists || stat.isDirectory || !stat.size) continue;
    await enqueueCapture({
      sourceUri: uri,
      title: '待恢复录像 ' + name.slice(0, 8),
      capturedAt: isoWithOffset(new Date(stat.modificationTime * 1000 || Date.now())),
      extractAudio: false,
      preset: 'balanced',
      durationSec: 0,
      location: null,
      recovered: true,
    });
  }
}

let initialized = false;

export async function initUploadQueue(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const stored = await listUploadTasks();
  // Cancelled tasks are discarded uploads; their rows are only clutter.
  for (const t of stored.filter((s) => s.status === 'cancelled')) await deleteUploadTask(t.id);
  const tasks = stored
    .filter((t) => t.status !== 'cancelled')
    // A task that was mid-flight when the app died is resumed, never restarted. `completing`
    // stays as is: ensureSession() detects a session the node already completed.
    .map((t) => (t.status === 'uploading' || t.status === 'hashing' ? { ...t, status: 'pending' as const } : t));
  uploadStore.set({ tasks });
  await recoverOrphanCaptures(tasks);
  NetInfo.addEventListener(state => {
    const previous = unmeteredWifi;
    unmeteredWifi = state.type === 'wifi' && !!state.isConnected && state.details?.isConnectionExpensive === false;
    if (unmeteredWifi && !previous) void pump();
  });
  onNodeOnline(() => {
    resetRetryBackoff();
    void pump();
  });
  onNodeUnpair(() => {
    resetRetryBackoff();
    for (const ctrl of activeControllers.values()) ctrl.abort();
    // Sessions belong to their original node and resume only when it reconnects.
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
