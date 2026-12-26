/**
 * Two-way sync between the phone Vault mirror and the paired Worker.
 *
 *  push (first, one space at a time, each isolated in its own try/catch):
 *                pending attachments -> POST /api/spaces/{id}/attachments
 *                dirty pins          -> GET /api/spaces/{id}, merge by pin.id with the local
 *                                       change log (pin_changes), then PATCH /api/spaces/{id}/pins
 *                dirty camera/meta   -> PATCH /api/spaces/{id}
 *                A 404 keeps the pending edits and reports a per-space error. The
 *                run continues; it can never block the other spaces or the pull.
 *  pull (second): GET /api/spaces -> for each space, GET /api/spaces/{id}; always refresh the
 *                 lightweight metadata (manifest.json, cover, ambient audio, pin photos), and
 *                 auto-download the splat only up to AUTO_SPLAT_MAX_BYTES. Larger splats are
 *                 fetched on demand when the card is tapped. Spaces with unpushed local edits
 *                 are never overwritten.
 *
 * Also polls GET /api/jobs to drive the reconstruction queue cards.
 */
import * as FileSystem from 'expo-file-system';
import { AppState, type AppStateStatus } from 'react-native';

import { createStore } from '../state/store';
import {
  clearAllForSpace,
  clearDirty,
  clearPinChanges,
  dirtyKindsForSpace,
  dirtySpaceIds,
  listPendingAttachments,
  listPendingSync,
  listPinChanges,
  removePendingAttachment,
  type PinChangeOp,
  type PinChangeRow,
} from '../storage/database';
import {
  deleteSpaceAssets as deleteLocalSpaceAssets,
  deleteSpaceCache,
  ensureDir,
  fileExists,
  isSafeRelativePath,
  listLocalManifests,
  localCoverUri,
  pruneAttachments,
  readManifest,
  renameAttachment,
  spaceDir,
  spaceFileUri,
  toManifest,
  updateManifest,
  writeManifestIfChanged,
  hasLocalSplat,
} from '../storage/localVault';
import {
  ACTIVE_JOB_STATES,
  type JobStatus,
  type Manifest,
  type MemoryPin,
  type SpaceSummary,
} from '../types/contracts';
import type { GalleryItem, PendingSyncRow } from '../types/local';
import { Sha256 } from '../utils/sha256';
import { decodeBase64Into } from '../utils/base64';
import { randomId } from '../utils/ids';
import {
  clearAttachmentRemaps,
  recordAttachmentRemap,
  resolveAttachmentRemap,
  withSpaceLock,
} from '../utils/spaceLock';
import { ApiError, toApiError, type ApiClient } from './apiClient';
import { getClient, isCaptureActive, isOnline, onNodeOnline, onNodeUnpair, reportUnauthorized } from './nodeService';
import { releaseTasksForJob, uploadStore } from './uploadQueue';

export { recordAttachmentRemap, resolveAttachmentRemap, withSpaceLock };

/** Splats up to this size are mirrored automatically during pull (all real `.spz` files are 2–12 MB). */
export const AUTO_SPLAT_MAX_BYTES = 32 * 1024 * 1024;
/** Pending attachment rows not referenced by any pin are dropped only after this grace period. */
const STALE_PENDING_MS = 2 * 60 * 1000;
/** Rough lower bound for an SH-degree-0 binary PLY when the node does not report a size. */
const PLY_BYTES_PER_SPLAT = 68;
/** Minimum free storage buffer kept on disk before downloading a large splat. */
const SPLAT_DISK_BUFFER_BYTES = 100 * 1024 * 1024;
/** Number of spaces whose metadata is pulled in parallel during `pullSpaces`. */
const PULL_CONCURRENCY = 4;

export interface SyncState {
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  remote: SpaceSummary[];
  jobs: JobStatus[];
  /** Incremented whenever local Vault content changes; screens reload on change. */
  vaultVersion: number;
  /** Set of space IDs currently downloading a splat. */
  downloading: ReadonlySet<string>;
  /** Remote splat size (bytes) for spaces whose splat was too large to auto-download. */
  deferredSplatBytes: Record<string, number>;
}

export const syncStore = createStore<SyncState>({
  syncing: false,
  lastSyncAt: null,
  lastError: null,
  remote: [],
  jobs: [],
  vaultVersion: 0,
  downloading: new Set<string>(),
  deferredSplatBytes: {},
});

function setDownloading(spaceId: string, active: boolean): void {
  const prev = syncStore.get().downloading;
  if (active === prev.has(spaceId)) return;
  const next = new Set(prev);
  if (active) next.add(spaceId);
  else next.delete(spaceId);
  syncStore.set({ downloading: next });
}

export function bumpVault(): void {
  syncStore.set((prev) => ({ vaultVersion: prev.vaultVersion + 1 }));
}

function setDeferred(spaceId: string, bytes: number | null): void {
  const prev = syncStore.get().deferredSplatBytes;
  if (bytes === null ? !(spaceId in prev) : prev[spaceId] === bytes) return;
  const next = { ...prev };
  if (bytes === null) delete next[spaceId];
  else next[spaceId] = bytes;
  syncStore.set({ deferredSplatBytes: next });
}

/** Cheap structural equality for small JSON payloads (job lists, space summaries). */
function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// cancellable downloads
// ---------------------------------------------------------------------------

export class DownloadCancelledError extends Error {
  constructor() {
    super('已取消下载');
    this.name = 'DownloadCancelledError';
  }
}

export interface CancelToken {
  readonly cancelled: boolean;
  /** Registers a cancel hook; returns an unregister function. */
  onCancel(fn: () => void): () => void;
}

export interface CancelHandle extends CancelToken {
  cancel(): void;
}

export function createCancelHandle(): CancelHandle {
  let cancelled = false;
  const hooks = new Set<() => void>();
  return {
    get cancelled() {
      return cancelled;
    },
    onCancel(fn) {
      hooks.add(fn);
      return () => {
        hooks.delete(fn);
      };
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      hooks.forEach((fn) => fn());
      hooks.clear();
    },
  };
}

export function isDownloadCancelled(e: unknown): boolean {
  return e instanceof DownloadCancelledError;
}

function mimeFor(rel: string): string {
  if (/\.png$/i.test(rel)) return 'image/png';
  if (/\.webp$/i.test(rel)) return 'image/webp';
  return 'image/jpeg';
}

function isNotFound(e: unknown): boolean {
  const err = toApiError(e);
  return err.status === 404 || err.code === 'ERR_NOT_FOUND';
}

/** Unreachable node or a gateway hiccup: abort the whole run and retry on the next trigger. */
function isTransient(e: unknown): boolean {
  const err = toApiError(e);
  return err.isNetwork || err.status === 502 || err.status === 503 || err.status === 504;
}

/** Auth invalid or rate limited: abort immediately instead of hammering every space in the loop. */
function isAuthOrRateLimit(e: unknown): boolean {
  const err = toApiError(e);
  return err.status === 401 || err.code === 'ERR_UNAUTHORIZED' || err.status === 429 || err.code === 'ERR_RATE_LIMITED';
}

function handleAbortableSyncError(e: unknown): ApiError | null {
  if (isAuthOrRateLimit(e)) {
    const err = toApiError(e);
    if (err.status === 401 || err.code === 'ERR_UNAUTHORIZED') reportUnauthorized();
    return err;
  }
  if (isTransient(e)) return toApiError(e);
  return null;
}

// ---------------------------------------------------------------------------
// pin merge
// ---------------------------------------------------------------------------

/**
 * Merges by `pin.id`:
 *  - remote pins are the base (keeps pins added or edited on the Desktop),
 *  - pins with a local `upsert` take the local version (also re-added if missing remotely),
 *  - pins with a local `delete` are removed,
 *  - local pins without a change entry follow the remote (a Desktop deletion wins).
 */
export function mergePins(
  local: MemoryPin[],
  remote: MemoryPin[],
  changes: ReadonlyMap<string, PinChangeOp>,
): MemoryPin[] {
  const localById = new Map(local.map((p) => [p.id, p] as const));
  const out: MemoryPin[] = [];
  const seen = new Set<string>();
  for (const r of remote) {
    const op = changes.get(r.id);
    seen.add(r.id);
    if (op === 'delete') continue;
    const l = localById.get(r.id);
    out.push(op === 'upsert' && l ? l : r);
  }
  for (const l of local) {
    if (!seen.has(l.id) && changes.get(l.id) === 'upsert') out.push(l);
  }
  return out;
}

function changeMap(rows: PinChangeRow[]): Map<string, PinChangeOp> {
  return new Map(rows.map((r) => [r.pinId, r.op] as const));
}

// ---------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------

async function pushAttachments(client: ApiClient, spaceId: string): Promise<number> {
  let uploadedTotal = 0;
  // Loop until no referenced pending attachments remain (covers photos added mid-push).
  for (let pass = 0; pass < 5; pass += 1) {
    const rows = await listPendingAttachments(spaceId);
    if (rows.length === 0) break;
    let progressed = 0;
    for (const row of rows) {
      const manifest = await readManifest(spaceId);
      if (!manifest) throw new Error('本地空间暂不可读，待上传照片已保留');
      const referenced = manifest.pins.some((p) => p.photos.includes(row.localPath));
      const uri = spaceFileUri(spaceId, row.localPath);
      if (!(await fileExists(uri))) {
        if (referenced) throw new Error('待上传照片暂不可读，已保留照片引用');
        await removePendingAttachment(spaceId, row.localPath);
        continue;
      }
      if (!referenced) {
        // A pin save registers the photo before it writes the manifest; give it time to land.
        if (Date.now() - Date.parse(row.createdAt) > STALE_PENDING_MS) {
          await removePendingAttachment(spaceId, row.localPath);
        }
        continue;
      }
      const filename = row.localPath.split('/').pop() ?? 'photo.jpg';
      const res = await client.uploadAttachment(spaceId, uri, filename, mimeFor(filename));
      await withSpaceLock(spaceId, async () => {
        if (!isSafeRelativePath(res.path) || !res.path.startsWith('attachments/')) throw new Error('照片未确认归档');
        if (res.path !== row.localPath) {
          // Align the local file name with the Worker's canonical path, record the remap so any
          // in-flight pin edit holding the old path does not delete or break it, then rewrite pins.
          if (await fileExists(uri)) {
            await renameAttachment(spaceId, row.localPath, res.path);
          }
          recordAttachmentRemap(spaceId, row.localPath, res.path);
          await updateManifest(spaceId, (m) => ({
            ...m,
            pins: m.pins.map((p) => ({
              ...p,
              photos: p.photos.map((ph) => (ph === row.localPath ? res.path : ph)),
            })),
          }));
        }
        await removePendingAttachment(spaceId, row.localPath);
      });
      progressed += 1;
      uploadedTotal += 1;
    }
    if (progressed === 0) break;
  }
  return uploadedTotal;
}

async function pushPins(client: ApiClient, spaceId: string, row: PendingSyncRow): Promise<boolean> {
  const snapshot = await withSpaceLock(spaceId, async () => {
    const manifest = await readManifest(spaceId);
    if (!manifest) throw new Error('本地空间暂不可读，已保留待同步修改');
    const pending = new Set((await listPendingAttachments(spaceId)).map(a => a.localPath));
    if (manifest.pins.some(p => p.photos.some(ph => pending.has(ph)))) return null;
    const log = await listPinChanges(spaceId);
    const pushRev = Math.max(row.rev, ...log.map(c => c.rev));
    const ids = log.length ? log.map(c => c.pinId) : manifest.pins.map(p => p.id);
    const changes = ids.map(id => ({
      id, source_frame: manifest.unplaced_pins?.[id] ?? manifest.coordinate_frame_id ?? 'legacy',
      before: manifest.base_pins?.find(p => p.id === id) ?? null,
      after: manifest.pins.find(p => p.id === id) ?? null,
    }));
    return { pushRev, changes };
  });
  if (!snapshot) return false;
  const { pushRev, changes } = snapshot;
  const submit = async () => {
    const remote = await client.getSpace(spaceId);
    if (remote.revision === undefined) throw new Error('请更新电脑节点以安全合并修改');
    return client.patchPins(spaceId, { changes, base_revision: remote.revision });
  };
  const res = await submit().catch(e => {
    if (toApiError(e).code === 'ERR_REVISION_CONFLICT') return submit();
    throw e;
  });

  // Mirror what the node stored, re-applying only edits made while this push was in flight.
  await withSpaceLock(spaceId, async () => {
    const later = (await listPinChanges(spaceId)).filter((c) => c.rev > pushRev);
    await updateManifest(spaceId, (m) => ({ ...m, revision: res.revision, unplaced_pins: res.unplaced_pins, base_pins: res.pins, pins: mergePins(m.pins, res.pins, changeMap(later)) }));
    await clearPinChanges(spaceId, pushRev);
  });
  return true;
}

/** Pushes one space. Throws on failure; the caller decides whether that is fatal. */
async function pushSpace(client: ApiClient, spaceId: string, rows: PendingSyncRow[]): Promise<number> {
  let pushed = await pushAttachments(client, spaceId);
  const manifest = await readManifest(spaceId);
  if (!manifest) {
    throw new Error('无法读取本地空间，待同步修改已保留');
  }
  for (const row of rows) {
    if (row.kind === 'pins') {
      const ok = await pushPins(client, spaceId, row);
      if (!ok) continue;
    } else {
      const latest = await withSpaceLock(spaceId, () => readManifest(spaceId));
      if (!latest) throw new Error('本地空间不可读');
      const remote = await client.getSpace(spaceId);
      const camera = row.kind === 'camera';
      const base = camera ? latest.base_camera : latest.base_title;
      const target = camera ? latest.initial_camera : latest.title;
      const current = camera ? remote.initial_camera : remote.title;
      if (camera && (remote.coordinate_frame_id ?? null) !== (latest.coordinate_frame_id ?? null))
        throw new Error('空间已重建，旧视角保留在手机，需选择同步版本');
      if (!sameJson(current, target) && !sameJson(current, base) &&
          (base !== undefined || remote.revision !== latest.revision))
        throw new Error('电脑和手机都修改了' + (camera ? '视角' : '标题') + '，请在节点设置中选择同步版本');
      const saved = sameJson(current, target) ? remote : await client.patchSpace(spaceId, {
        base_revision: remote.revision, ...(camera ? {initial_camera: latest.initial_camera} : {title: latest.title}),
      });
      await withSpaceLock(spaceId, () => updateManifest(spaceId, m => ({
        ...m, revision: saved.revision,
        ...(camera ? {base_camera: saved.initial_camera} : {base_title: saved.title}),
      })));
    }
    await clearDirty(spaceId, row.kind, row.rev);
    pushed += 1;
  }
  return pushed;
}

export interface PushResult {
  pushed: number;
  /** Human-readable, non-fatal per-space failures (the space stays dirty and is retried). */
  failures: string[];
}

export async function pushDirty(client: ApiClient): Promise<PushResult> {
  const rows = await listPendingSync();
  const spaces = new Set<string>(rows.map((r) => r.spaceId));
  for (const id of await dirtySpaceIds()) spaces.add(id);
  const result: PushResult = { pushed: 0, failures: [] };
  for (const spaceId of spaces) {
    if (!client.owns(spaceId)) continue;
    try {
      result.pushed += await pushSpace(
        client,
        spaceId,
        rows.filter((r) => r.spaceId === spaceId),
      );
    } catch (e) {
      const fatal = handleAbortableSyncError(e);
      if (fatal) throw fatal;
      if (isNotFound(e)) {
        result.failures.push(spaceId + '：电脑暂时找不到该空间，已保留本地修改');
        continue;
      }
      const title = (await readManifest(spaceId).catch(() => null))?.title ?? spaceId;
      result.failures.push(`${title}: ${toApiError(e).message}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// pull
// ---------------------------------------------------------------------------

export interface TransferProgress {
  /** 0..1, or null when the node sends no Content-Length. */
  fraction: number | null;
  written: number;
  total: number | null;
}

function parseContentLength(headers: Record<string, string> | undefined): number | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-length') {
      const n = Number(String(v).trim());
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

function hasNonIdentityEncoding(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-encoding') {
      const enc = String(v).trim().toLowerCase();
      if (enc && enc !== 'identity') return true;
    }
  }
  return false;
}

async function download(
  client: ApiClient,
  remotePath: string,
  destUri: string,
  onProgress?: (p: TransferProgress) => void,
  cancel?: CancelToken,
  digest?: string | null,
): Promise<void> {
  const tmp = `${destUri}.${randomId('dl')}.part`;
  const dir = destUri.slice(0, destUri.lastIndexOf('/') + 1);
  await ensureDir(dir);
  if (cancel?.cancelled) throw new DownloadCancelledError();
  const headers = { ...client.authHeaders(), 'Accept-Encoding': 'identity' };
  let promoted = false;
  try {
    let res: FileSystem.FileSystemDownloadResult | undefined;
    if (!onProgress && !cancel) {
      res = await FileSystem.downloadAsync(client.resolve(remotePath), tmp, { headers });
    } else {
      const task = FileSystem.createDownloadResumable(
        client.resolve(remotePath),
        tmp,
        { headers },
        (d) => {
          const total = d.totalBytesExpectedToWrite > 0 ? d.totalBytesExpectedToWrite : null;
          onProgress?.({
            fraction: total ? Math.min(1, d.totalBytesWritten / total) : null,
            written: d.totalBytesWritten,
            total,
          });
        },
      );
      const off = cancel?.onCancel(() => {
        void task.cancelAsync().catch(() => undefined);
      });
      try {
        res = await task.downloadAsync();
      } catch (e) {
        if (cancel?.cancelled) throw new DownloadCancelledError();
        throw e;
      } finally {
        off?.();
      }
      if (cancel?.cancelled || !res) throw new DownloadCancelledError();
    }
    if (res.status < 200 || res.status >= 300) {
      const code =
        res.status === 404
          ? 'ERR_NOT_FOUND'
          : res.status === 401
            ? 'ERR_UNAUTHORIZED'
            : res.status === 429
              ? 'ERR_RATE_LIMITED'
              : 'ERR_DOWNLOAD_FAILED';
      if (res.status === 401) reportUnauthorized();
      throw new ApiError(res.status, code, `下载失败 HTTP ${res.status}: ${remotePath}`);
    }
    const stat = await FileSystem.getInfoAsync(tmp);
    const actualSize = stat.exists && !stat.isDirectory ? stat.size : 0;
    if (actualSize <= 0) {
      throw new ApiError(0, 'ERR_DOWNLOAD_FAILED', `下载文件为空: ${remotePath}`);
    }
    const expectedLen = parseContentLength(res.headers);
    if (expectedLen !== null && !hasNonIdentityEncoding(res.headers) && actualSize !== expectedLen) {
      throw new ApiError(0, 'ERR_DOWNLOAD_FAILED', `下载文件不完整（${actualSize}/${expectedLen} 字节）: ${remotePath}`);
    }
    if (digest) {
      const hash = new Sha256();
      const buf = new Uint8Array(512 * 1024);
      for (let position = 0; position < actualSize; position += buf.length) {
        if (cancel?.cancelled) throw new DownloadCancelledError();
        const length = Math.min(actualSize - position, buf.length);
        const data = await FileSystem.readAsStringAsync(tmp, {
          encoding: FileSystem.EncodingType.Base64, position, length,
        });
        if (decodeBase64Into(data, buf, 0) !== length) throw new Error('模型读取不完整');
        hash.update(buf.subarray(0, length));
      }
      if (hash.digestHex() !== digest) throw new Error('模型校验失败，已保留旧版本');
    }
    if (cancel?.cancelled) throw new DownloadCancelledError();
    try {
      // Android rename(2) atomically replaces destUri; fall back to delete+move where refused.
      await FileSystem.moveAsync({ from: tmp, to: destUri });
    } catch {
      // Never remove a known good copy after a failed move.
      throw new Error('缓存更新失败，已保留旧文件');
    }
    promoted = true;
  } finally {
    if (!promoted) {
      await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => undefined);
    }
  }
}

/**
 * Size of a remote file without downloading it. The Worker's GET route has no HEAD, so this sends
 * `Range: bytes=0-0` and aborts as soon as headers arrive (also safe if Range is ignored).
 */
function probeRemoteSize(client: ApiClient, remotePath: string, timeoutMs = 8000): Promise<number | null> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (value: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        xhr.abort();
      } catch {
        // already finished
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    xhr.onreadystatechange = () => {
      if (xhr.readyState < 2) return; // HEADERS_RECEIVED
      if (xhr.status < 200 || xhr.status >= 300) {
        finish(null);
        return;
      }
      const range = /\/(\d+)\s*$/.exec(xhr.getResponseHeader('Content-Range') ?? '');
      if (range) {
        finish(Number(range[1]));
        return;
      }
      const len = Number(xhr.getResponseHeader('Content-Length'));
      finish(xhr.status === 200 && Number.isFinite(len) && len > 0 ? len : null);
    };
    xhr.onerror = () => finish(null);
    try {
      xhr.open('GET', client.resolve(remotePath));
      for (const [k, v] of Object.entries(client.authHeaders())) xhr.setRequestHeader(k, v);
      xhr.setRequestHeader('Range', 'bytes=0-0');
      xhr.send();
    } catch {
      finish(null);
    }
  });
}

function vaultPath(spaceId: string, rel: string): string {
  return `/vault/${encodeURIComponent(spaceId)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
}

async function deleteLocal(spaceId: string, rel: string | null): Promise<void> {
  if (!rel || !isSafeRelativePath(rel)) return;
  await FileSystem.deleteAsync(spaceFileUri(spaceId, rel), { idempotent: true }).catch(() => undefined);
}

export interface DownloadOptions {
  /** Re-download every asset even if a local copy exists. */
  force?: boolean;
  /** `auto` (pull): splat only up to AUTO_SPLAT_MAX_BYTES. `always`: user tapped / asked for it. */
  splat?: 'auto' | 'always';
  /** Splat download progress (the heavy file); metadata files are not reported. */
  onProgress?: (p: TransferProgress) => void;
  /** Cancels an in-flight splat download (throws DownloadCancelledError). */
  cancel?: CancelToken;
}

// Per-space download serialization + deduplication + cancellation for delete/clear operations.
const spaceDownloadLocks = new Map<string, Promise<unknown>>();
const inflightAutoDownloads = new Map<string, Promise<{ manifest: Manifest; changed: boolean }>>();
const activeDownloadCancels = new Map<string, Set<CancelHandle>>();

function cancelActiveDownloads(spaceId: string): void {
  const handles = activeDownloadCancels.get(spaceId);
  if (!handles) return;
  for (const h of handles) h.cancel();
}

function registerDownloadCancel(spaceId: string, parent?: CancelToken): { handle: CancelHandle; dispose: () => void } {
  const handle = createCancelHandle();
  if (parent?.cancelled) handle.cancel();
  const offParent = parent?.onCancel(() => handle.cancel());
  let set = activeDownloadCancels.get(spaceId);
  if (!set) {
    set = new Set();
    activeDownloadCancels.set(spaceId, set);
  }
  set.add(handle);
  return {
    handle,
    dispose: () => {
      offParent?.();
      const cur = activeDownloadCancels.get(spaceId);
      if (cur) {
        cur.delete(handle);
        if (cur.size === 0) activeDownloadCancels.delete(spaceId);
      }
    },
  };
}

function withSpaceDownloadLock<R>(spaceId: string, fn: () => Promise<R>): Promise<R> {
  const prev = spaceDownloadLocks.get(spaceId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  spaceDownloadLocks.set(spaceId, tail);
  void tail.then(() => {
    if (spaceDownloadLocks.get(spaceId) === tail) spaceDownloadLocks.delete(spaceId);
  });
  return run;
}

async function assertEnoughDiskSpace(requiredBytes: number | null): Promise<void> {
  try {
    const free = await FileSystem.getFreeDiskStorageAsync();
    if (!Number.isFinite(free) || free <= 0) return;
    const minNeeded = (requiredBytes ?? 0) + SPLAT_DISK_BUFFER_BYTES;
    if (free < minNeeded) {
      throw new ApiError(0, 'ERR_LOCAL', '手机存储空间不足，请清理后重试');
    }
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // Platform does not expose free storage; proceed best-effort.
  }
}

/** Downloads a space's metadata (+ splat when allowed) into the phone Vault. */
export async function downloadSpace(client: ApiClient, spaceId: string, opts: DownloadOptions = {}): Promise<Manifest> {
  return (await downloadSpaceTracked(client, spaceId, opts)).manifest;
}

/** Same as downloadSpace, also reporting whether anything on disk changed (for a single bumpVault). */
function downloadSpaceTracked(
  client: ApiClient,
  spaceId: string,
  opts: DownloadOptions = {},
): Promise<{ manifest: Manifest; changed: boolean }> {
  const isDedupableAuto = !opts.force && (opts.splat ?? 'auto') === 'auto' && !opts.onProgress && !opts.cancel;
  if (isDedupableAuto) {
    const existing = inflightAutoDownloads.get(spaceId);
    if (existing) return existing;
    const p = withSpaceDownloadLock(spaceId, () => downloadSpaceTrackedImpl(client, spaceId, opts)).finally(() => {
      if (inflightAutoDownloads.get(spaceId) === p) inflightAutoDownloads.delete(spaceId);
    });
    inflightAutoDownloads.set(spaceId, p);
    return p;
  }
  return withSpaceDownloadLock(spaceId, async () => {
    if (opts.cancel?.cancelled) throw new DownloadCancelledError();
    return downloadSpaceTrackedImpl(client, spaceId, opts);
  });
}

async function downloadSpaceTrackedImpl(
  client: ApiClient,
  spaceId: string,
  opts: DownloadOptions = {},
): Promise<{ manifest: Manifest; changed: boolean }> {
  const force = opts.force ?? false;
  const splatMode = opts.splat ?? 'auto';
  const { handle: dlCancel, dispose: disposeCancel } = registerDownloadCancel(spaceId, opts.cancel);
  let changed = false;
  try {
    if (dlCancel.cancelled) throw new DownloadCancelledError();
    const detail = await client.getSpace(spaceId);
    if (dlCancel.cancelled) throw new DownloadCancelledError();
    const manifest = toManifest(detail);
    const local = await readManifest(spaceId);
    const rebuilt = local !== null && (local.model_version !== manifest.model_version ||
      local.reconstruction.created_at !== manifest.reconstruction.created_at);
    if (local && (local.revision ?? 0) > (manifest.revision ?? 0)) return { manifest: local, changed: false };
    await ensureDir(spaceDir(spaceId));

    // Lightweight metadata: always mirrored.
    const light: Array<{ rel: string | null; remote: string | null }> = [
      { rel: manifest.assets.cover, remote: detail.urls.cover },
      { rel: manifest.assets.ambient_audio, remote: detail.urls.ambient_audio },
    ];
    for (const a of light) {
      if (!a.rel || !a.remote || !isSafeRelativePath(a.rel)) continue;
      const dest = spaceFileUri(spaceId, a.rel);
      if (force || rebuilt || !(await fileExists(dest))) {
        await download(client, a.remote, dest, undefined, dlCancel);
        changed = true;
      }
    }

    // Splat: size-gated in auto mode, with free-disk pre-check before downloading.
    const splatRel = manifest.assets.splat;
    if (isSafeRelativePath(splatRel) && detail.urls.splat) {
      const dest = spaceFileUri(spaceId, splatRel);
      const have = await fileExists(dest);
      if (force || rebuilt || !have) {
        let allowed = splatMode === 'always';
        let size: number | null = syncStore.get().deferredSplatBytes[spaceId] ?? null;
        if (!allowed || size === null) {
          size = await probeRemoteSize(client, detail.urls.splat);
          if (size === null && !/\.spz$/i.test(splatRel)) {
            size = manifest.reconstruction.splat_count * PLY_BYTES_PER_SPLAT;
          }
          if (!allowed) allowed = size !== null && size <= AUTO_SPLAT_MAX_BYTES;
        }
        if (allowed) {
          await assertEnoughDiskSpace(size);
          setDownloading(spaceId, true);
          try {
            await download(client, detail.urls.splat, dest, opts.onProgress, dlCancel, manifest.model_sha256);
          } finally {
            setDownloading(spaceId, false);
          }
          changed = true;
          setDeferred(spaceId, null);
        } else {
          setDeferred(spaceId, size);
          if (local && await hasLocalSplat(local)) return { manifest: local, changed: false };
        }
      } else {
        setDeferred(spaceId, null);
      }
    }

    // Pin photos: existence checks in parallel, downloads only for what is missing.
    const photos = manifest.pins.flatMap((pin) => pin.photos).filter((p) => isSafeRelativePath(p));
    const missing = force
      ? photos
      : (
          await Promise.all(photos.map(async (p) => ((await fileExists(spaceFileUri(spaceId, p))) ? null : p)))
        ).filter((p): p is string => p !== null);
    for (const photo of missing) {
      if (dlCancel.cancelled) throw new DownloadCancelledError();
      try {
        await download(client, vaultPath(client.remoteId(spaceId), photo), spaceFileUri(spaceId, photo), undefined, dlCancel);
        changed = true;
      } catch (e) {
        if (isDownloadCancelled(e)) throw e;
        // A missing attachment must not block the whole space from being cached.
      }
    }

    let finalManifest = manifest;
    await withSpaceLock(spaceId, async () => {
      if (dlCancel.cancelled) throw new DownloadCancelledError();
      // Re-check dirty state under lock right before writing manifest.json. Even when dirty,
      // merge non-dirty remote fields (assets, reconstruction, and non-dirty camera/meta) into
      // local manifest.json so rebuilt splat pointers never dangle, while keeping local pins intact.
      const [dirtyKinds, pendingAtts] = await Promise.all([
        dirtyKindsForSpace(spaceId),
        listPendingAttachments(spaceId),
      ]);
      const isDirty = dirtyKinds.size > 0 || pendingAtts.length > 0;
      if (isDirty) {
        const cur = await readManifest(spaceId);
        if (cur) {
          // A concurrent edit owns its original model until it has been acknowledged.
          finalManifest = cur;
          return;
        }
      }
      const current = await readManifest(spaceId);
      if (current && (current.revision ?? 0) > (manifest.revision ?? 0)) {
        finalManifest = current;
        return;
      }
      if (await writeManifestIfChanged(manifest)) changed = true;
      try {
        const pending = new Set(pendingAtts.map((r) => r.localPath));
        if ((await pruneAttachments(manifest, pending)) > 0) changed = true;
      } catch {
        // Pruning is housekeeping only.
      }
    });
    if (local && finalManifest === manifest) {
      for (const asset of ['splat', 'ambient_audio', 'cover'] as const) {
        if (local.assets[asset] && !Object.values(manifest.assets).includes(local.assets[asset]))
          await deleteLocal(spaceId, local.assets[asset]);
      }
    }
    return { manifest: finalManifest, changed };
  } finally {
    disposeCancel();
  }
}

export interface PullResult {
  failures: string[];
  /** True when any local Vault file changed (caller bumps the gallery once). */
  changed: boolean;
}

/** Returns non-fatal per-space failures; throws only when the node becomes unreachable or auth fails. */
export async function pullSpaces(client: ApiClient): Promise<PullResult> {
  const list = await client.listSpaces();
  if (client.nodeId !== getClient()?.nodeId) return { failures: [], changed: false };
  if (!sameJson(syncStore.get().remote, list.spaces)) syncStore.set({ remote: list.spaces });
  const dirty = await dirtySpaceIds();
  const candidates = list.spaces.filter((s) => !dirty.has(s.id));
  const failures: string[] = [];
  let changed = false;
  let fatalError: ApiError | null = null;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (fatalError) return;
      const idx = cursor;
      cursor += 1;
      if (idx >= candidates.length) return;
      const summary = candidates[idx];
      try {
        if ((await downloadSpaceTracked(client, summary.id)).changed) changed = true;
      } catch (e) {
        if (isDownloadCancelled(e)) continue;
        const fatal = handleAbortableSyncError(e);
        if (fatal) {
          if (!fatalError) fatalError = fatal;
          return;
        }
        failures.push(`${summary.title}: ${toApiError(e).message}`);
      }
    }
  };

  const workerCount = Math.min(PULL_CONCURRENCY, candidates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (fatalError) throw fatalError;
  return { failures, changed };
}

let syncing: Promise<void> | null = null;
let resyncRequested = false;

/** If a sync run is currently in flight, schedule one follow-up pass as soon as it finishes. */
export function requestResyncIfBusy(): void {
  if (syncing !== null) resyncRequested = true;
}

/** Push local edits first, then pull. Safe to call often; concurrent calls share one run. */
export function syncAll(): Promise<void> {
  if (syncing) { resyncRequested = true; return syncing; }
  if (!isOnline() || !getClient()) return Promise.resolve();
  syncing = (async () => {
    const client = getClient();
    if (!client || !isOnline()) return;
    syncStore.set({ syncing: true, lastError: null });
    let changed = false;
    try {
      const push = await pushDirty(client);
      changed = push.pushed > 0;
      const pull = await pullSpaces(client);
      changed = changed || pull.changed;
      const problems = [...push.failures, ...pull.failures];
      syncStore.set({ lastSyncAt: Date.now(), lastError: problems.length > 0 ? problems.join('\n') : null });
    } catch (e) {
      // A partial run may still have written files: refresh to be safe.
      changed = true;
      syncStore.set({ lastError: toApiError(e).message });
    } finally {
      syncStore.set({ syncing: false });
      // One gallery reload per sync run (was one per space, an O(N²) disk walk).
      if (changed) bumpVault();
      const followUp = resyncRequested;
      resyncRequested = false;
      syncing = null;
      if (followUp && isOnline()) void syncAll();
    }
  })();
  return syncing;
}

/** Explicitly reconcile pending title/camera changes without clearing pin edits. */
export async function resolveMetadata(spaceId: string, keepLocal: boolean): Promise<void> {
  const client = getClient();
  if (!client || !isOnline()) throw new Error('请先连接原节点');
  const pending = (await listPendingSync()).filter(r => r.spaceId === spaceId && r.kind !== 'pins');
  const remote = await client.getSpace(spaceId);
  await withSpaceLock(spaceId, async () => {
    const dirty = await listPendingSync();
    for (const row of pending) {
      if (!dirty.some(r => r.rev === row.rev && r.kind === row.kind && r.spaceId === spaceId)) continue;
      const camera = row.kind === 'camera';
      await updateManifest(spaceId, m => {
        if (keepLocal && camera && (m.coordinate_frame_id ?? null) !== (remote.coordinate_frame_id ?? null))
          throw new Error('无法把旧视角用于新坐标，请选择电脑版本后重新设置');
        return camera ? {...m, base_camera: remote.initial_camera, initial_camera: keepLocal ? m.initial_camera : remote.initial_camera}
                      : {...m, base_title: remote.title, title: keepLocal ? m.title : remote.title};
      });
      if (!keepLocal) await clearDirty(spaceId, row.kind, row.rev);
    }
  });
  bumpVault();
  await syncAll();
}

export async function deleteSpace(spaceId: string, opts: { remote: boolean }): Promise<void> {
  if (opts.remote) {
    const client = getClient();
    if (!client || !isOnline()) throw new Error('节点离线，无法删除电脑上的副本');
    await client.deleteSpace(spaceId);
    syncStore.set((prev) => ({ remote: prev.remote.filter((r) => r.id !== spaceId) }));
  }
  cancelActiveDownloads(spaceId);
  await withSpaceDownloadLock(spaceId, () =>
    withSpaceLock(spaceId, async () => {
      await deleteSpaceCache(spaceId);
      await clearAllForSpace(spaceId);
      clearAttachmentRemaps(spaceId);
      setDeferred(spaceId, null);
    }),
  );
  bumpVault();
}

/**
 * Cancels any in-flight download and removes heavy local assets (splat + ambient audio) for a
 * space under `withSpaceDownloadLock` + `withSpaceLock`. Returns bytes freed.
 */
export async function deleteSpaceAssets(spaceId: string): Promise<number> {
  cancelActiveDownloads(spaceId);
  return withSpaceDownloadLock(spaceId, () =>
    withSpaceLock(spaceId, async () => {
      const m = await readManifest(spaceId);
      return m ? deleteLocalSpaceAssets(m) : 0;
    }),
  );
}

// ---------------------------------------------------------------------------
// gallery
// ---------------------------------------------------------------------------

/**
 * Builds every gallery card (local Vault entries + remote-only summaries). Search filtering is
 * done in memory by the screen (`filterGallery`), so typing never touches the disk.
 */
export async function loadGallery(): Promise<GalleryItem[]> {
  const [manifests, dirty] = await Promise.all([listLocalManifests(), dirtySpaceIds().catch(() => new Set<string>())]);
  const client = getClient();
  const { deferredSplatBytes: deferred, remote } = syncStore.get();
  const remoteById = new Map(remote.map((r) => [r.id, r] as const));

  const localItems = await Promise.all(
    manifests.filter(m => !client?.nodeId || client.owns(m.id)).map(async (m): Promise<GalleryItem> => {
      const [cached, coverUri] = await Promise.all([hasLocalSplat(m), localCoverUri(m)]);
      return {
        id: m.id,
        title: m.title,
        capturedAt: m.captured_at,
        locationName: m.location?.name ?? null,
        pinCount: m.pins.length,
        coverUri,
        cached,
        remoteSplatBytes: cached ? null : deferred[m.id] ?? null,
        dirty: dirty.has(m.id),
        manifest: m,
        remote: remoteById.get(m.id) ?? null,
      };
    }),
  );
  const localIds = new Set(manifests.map((m) => m.id));
  const remoteItems: GalleryItem[] = remote
    .filter((r) => !localIds.has(r.id))
    .map((r) => ({
      id: r.id,
      title: r.title,
      capturedAt: r.captured_at,
      locationName: r.location?.name ?? null,
      pinCount: r.pin_count,
      coverUri: r.cover_url && client ? client.resolve(r.cover_url) : null,
      cached: false,
      remoteSplatBytes: deferred[r.id] ?? null,
      dirty: false,
      manifest: null,
      remote: r,
    }));
  return [...localItems, ...remoteItems].sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
}

/** Case-insensitive title / place substring match (same rule as `GET /api/spaces?q=`). */
export function filterGallery(items: GalleryItem[], query: string): GalleryItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((i) => i.title.toLowerCase().includes(q) || (i.locationName ?? '').toLowerCase().includes(q));
}

// ---------------------------------------------------------------------------
// jobs
// ---------------------------------------------------------------------------

const seenActive = new Set<string>();
const seenTerminal = new Set<string>();
let seededJobs = false;
let lastReconcile = 0;

export async function pollJobs(): Promise<void> {
  const client = getClient();
  if (!client || !isOnline()) return;
  try {
    const { jobs } = await client.listJobs({ limit: 50 });
    const known = new Set(jobs.map(j => j.job_id));
    const waiting = uploadStore.get().tasks.filter(t => t.status === 'completed' && t.jobId && t.nodeId === client.nodeId);
    for (const task of waiting) {
      if (!task.jobId || known.has(task.jobId)) continue;
      try {
        jobs.push(await client.getJob(task.jobId));
      } catch (error) {
        if (isNotFound(error) && task.spaceId) {
          try {
            await client.getSpace(client.localId(task.spaceId));
            await releaseTasksForJob(task.jobId);
            void syncAll();
          } catch { /* Keep the receipt until its archive is confirmed. */ }
        }
      }
    }
    if (client.nodeId !== getClient()?.nodeId) return;
    // Identical poll results must not re-render the queue / tab badge.
    if (!sameJson(syncStore.get().jobs, jobs)) syncStore.set({ jobs });
    for (const job of jobs) {
      if (ACTIVE_JOB_STATES.includes(job.status)) {
        seenActive.add(job.job_id);
        continue;
      }
      const ownTask = waiting.some(t => t.jobId === job.job_id);
      const unseen = seededJobs && !seenTerminal.has(job.job_id);
      seenTerminal.add(job.job_id);
      if (seenTerminal.size > 512) seenTerminal.delete(seenTerminal.values().next().value!);
      if (job.status === 'COMPLETED' && (unseen || seenActive.has(job.job_id) || ownTask)) {
        seenActive.delete(job.job_id);
        await releaseTasksForJob(job.job_id);
        try {
          await downloadSpace(client, client.localId(job.space_id));
          bumpVault();
        } catch {
          // Picked up again on the next pull-to-refresh.
        }
      } else if (job.status !== 'COMPLETED') {
        if (ownTask) await releaseTasksForJob(job.job_id);
        seenActive.delete(job.job_id);
      }
    }
    seededJobs = true;
    if (Date.now() - lastReconcile > 120000) {
      lastReconcile = Date.now();
      if (!syncing) void syncAll();
    }
  } catch {
    // Offline is handled by the node heartbeat.
  }
}

export async function cancelJob(jobId: string): Promise<void> {
  const client = getClient();
  if (!client) throw new Error('未连接节点');
  await client.cancelJob(jobId);
  await pollJobs();
}

let jobTimer: ReturnType<typeof setTimeout> | null = null;
let appActive = AppState.currentState === 'active';

function stopJobs(): void {
  if (jobTimer) clearTimeout(jobTimer);
  jobTimer = null;
}

function scheduleJobs(): void {
  stopJobs();
  if (!appActive) return;
  const active = syncStore.get().jobs.some((j) => ACTIVE_JOB_STATES.includes(j.status));
  const waiting = uploadStore.get().tasks.some((t) => t.status === 'completed' && t.nodeId === getClient()?.nodeId);
  jobTimer = setTimeout(
    () => {
      if (!appActive) return;
      // Recording: skip this tick (keeps CPU / radio for the camera); polling resumes right after.
      if (isCaptureActive()) {
        scheduleJobs();
        return;
      }
      void pollJobs().finally(scheduleJobs);
    },
    active || waiting ? 3000 : 15000,
  );
}

let initialized = false;

export function initSyncService(): void {
  if (initialized) return;
  initialized = true;
  onNodeOnline(() => {
    void syncAll();
    void pollJobs();
  });
  onNodeUnpair(() => {
    seededJobs = false;
    seenTerminal.clear();
    lastReconcile = 0;
    seenActive.clear();
    for (const id of activeDownloadCancels.keys()) cancelActiveDownloads(id);
    syncStore.set({ remote: [], jobs: [], deferredSplatBytes: {}, lastError: null });
  });
  AppState.addEventListener('change', (s: AppStateStatus) => {
    appActive = s === 'active';
    if (appActive) {
      if (isOnline()) void syncAll();
      void pollJobs().finally(scheduleJobs);
    } else {
      stopJobs();
    }
  });
  scheduleJobs();
}
