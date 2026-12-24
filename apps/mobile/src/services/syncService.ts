/**
 * Two-way sync between the phone Vault mirror and the paired Worker.
 *
 *  push (first, one space at a time, each isolated in its own try/catch):
 *                pending attachments -> POST /api/spaces/{id}/attachments
 *                dirty pins          -> GET /api/spaces/{id}, merge by pin.id with the local
 *                                       change log (pin_changes), then PATCH /api/spaces/{id}/pins
 *                dirty camera/meta   -> PATCH /api/spaces/{id}
 *                A 404 (space deleted on the Desktop) drops that space's pending queue and the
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
  dirtySpaceIds,
  listPendingAttachments,
  listPendingSync,
  listPinChanges,
  removePendingAttachment,
  type PinChangeOp,
  type PinChangeRow,
} from '../storage/database';
import {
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
import { randomId } from '../utils/ids';
import {
  clearAttachmentRemaps,
  recordAttachmentRemap,
  resolveAttachmentRemap,
  withSpaceLock,
} from '../utils/spaceLock';
import { toApiError, type ApiClient } from './apiClient';
import { getClient, isCaptureActive, isOnline, onNodeOnline, onNodeUnpair } from './nodeService';
import { releaseTasksForJob, uploadStore } from './uploadQueue';

export { recordAttachmentRemap, resolveAttachmentRemap, withSpaceLock };

/** Splats up to this size are mirrored automatically during pull (all real `.spz` files are 2–12 MB). */
export const AUTO_SPLAT_MAX_BYTES = 35 * 1024 * 1024;
/** Pending attachment rows not referenced by any pin are dropped only after this grace period. */
const STALE_PENDING_MS = 2 * 60 * 1000;
/** Rough lower bound for an SH-degree-0 binary PLY when the node does not report a size. */
const PLY_BYTES_PER_SPLAT = 68;

export interface SyncState {
  syncing: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  remote: SpaceSummary[];
  jobs: JobStatus[];
  /** Incremented whenever local Vault content changes; screens reload on change. */
  vaultVersion: number;
  downloading: string | null;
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
  downloading: null,
  deferredSplatBytes: {},
});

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
  const rows = await listPendingAttachments(spaceId);
  let renamedCount = 0;
  for (const row of rows) {
    const manifest = await readManifest(spaceId);
    const referenced = manifest?.pins.some((p) => p.photos.includes(row.localPath)) ?? false;
    const uri = spaceFileUri(spaceId, row.localPath);
    if (!(await fileExists(uri))) {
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
      if (res.path !== row.localPath && isSafeRelativePath(res.path)) {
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
        renamedCount += 1;
      }
      await removePendingAttachment(spaceId, row.localPath);
    });
  }
  return renamedCount;
}

async function pushPins(client: ApiClient, spaceId: string, row: PendingSyncRow): Promise<void> {
  const manifest = await readManifest(spaceId);
  if (!manifest) return;
  const logged = await listPinChanges(spaceId);
  // Dirty flags written by an older build have no change log: treat every local pin as edited,
  // which keeps both sides' pins (union) instead of dropping Desktop-added ones.
  const changes =
    logged.length > 0
      ? changeMap(logged)
      : new Map<string, PinChangeOp>(manifest.pins.map((p) => [p.id, 'upsert'] as const));
  const remote = await client.getSpace(spaceId);
  const merged = mergePins(manifest.pins, remote.pins, changes);
  const res = await client.patchPins(spaceId, { pins: merged });

  // Mirror what the node stored, re-applying only edits made while this push was in flight.
  await withSpaceLock(spaceId, async () => {
    const later = (await listPinChanges(spaceId)).filter((c) => c.updatedAt > row.updatedAt);
    await updateManifest(spaceId, (m) => ({ ...m, pins: mergePins(m.pins, res.pins, changeMap(later)) }));
    await clearPinChanges(spaceId, row.updatedAt);
  });
}

/** Pushes one space. Throws on failure; the caller decides whether that is fatal. */
async function pushSpace(client: ApiClient, spaceId: string, rows: PendingSyncRow[]): Promise<number> {
  let pushed = await pushAttachments(client, spaceId);
  const manifest = await readManifest(spaceId);
  if (!manifest) {
    // The local copy is gone (cache cleared): nothing left to push, don't keep it dirty forever.
    await clearAllForSpace(spaceId);
    return pushed;
  }
  for (const row of rows) {
    if (row.kind === 'pins') {
      await pushPins(client, spaceId, row);
    } else if (row.kind === 'camera') {
      const latest = (await readManifest(spaceId)) ?? manifest;
      await client.patchSpace(spaceId, { initial_camera: latest.initial_camera });
    } else {
      const latest = (await readManifest(spaceId)) ?? manifest;
      await client.patchSpace(spaceId, { title: latest.title, location: latest.location });
    }
    await clearDirty(spaceId, row.kind, row.updatedAt);
    pushed += 1;
  }
  return pushed;
}

export interface PushResult {
  pushed: number;
  /** Human-readable, non-fatal per-space failures (the space stays dirty and is retried). */
  failures: string[];
  /** Spaces whose pending edits were dropped because the node no longer has them (404). */
  dropped: string[];
}

export async function pushDirty(client: ApiClient): Promise<PushResult> {
  const rows = await listPendingSync();
  const spaces = new Set<string>(rows.map((r) => r.spaceId));
  for (const id of await dirtySpaceIds()) spaces.add(id);
  const result: PushResult = { pushed: 0, failures: [], dropped: [] };
  for (const spaceId of spaces) {
    try {
      result.pushed += await pushSpace(
        client,
        spaceId,
        rows.filter((r) => r.spaceId === spaceId),
      );
    } catch (e) {
      if (isTransient(e)) throw toApiError(e);
      if (isNotFound(e)) {
        await clearAllForSpace(spaceId);
        result.dropped.push(spaceId);
        console.warn(`[sync] space "${spaceId}" no longer exists on the node (404); dropped its pending edits`);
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

async function download(
  client: ApiClient,
  remotePath: string,
  destUri: string,
  onProgress?: (p: TransferProgress) => void,
  cancel?: CancelToken,
): Promise<void> {
  const tmp = `${destUri}.${randomId('dl')}.part`;
  const dir = destUri.slice(0, destUri.lastIndexOf('/') + 1);
  await ensureDir(dir);
  if (cancel?.cancelled) throw new DownloadCancelledError();
  let promoted = false;
  try {
    let res: FileSystem.FileSystemDownloadResult | undefined;
    if (!onProgress && !cancel) {
      res = await FileSystem.downloadAsync(client.resolve(remotePath), tmp, { headers: client.authHeaders() });
    } else {
      const task = FileSystem.createDownloadResumable(
        client.resolve(remotePath),
        tmp,
        { headers: client.authHeaders() },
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
      throw new Error(`下载失败 HTTP ${res.status}: ${remotePath}`);
    }
    const stat = await FileSystem.getInfoAsync(tmp);
    const actualSize = stat.exists && !stat.isDirectory ? stat.size : 0;
    if (actualSize <= 0) {
      throw new Error(`下载文件为空: ${remotePath}`);
    }
    const expectedLen = parseContentLength(res.headers);
    if (expectedLen !== null && actualSize !== expectedLen) {
      throw new Error(`下载文件不完整（${actualSize}/${expectedLen} 字节）: ${remotePath}`);
    }
    try {
      // Android rename(2) atomically replaces destUri; fall back to delete+move where refused.
      await FileSystem.moveAsync({ from: tmp, to: destUri });
    } catch {
      await FileSystem.deleteAsync(destUri, { idempotent: true });
      await FileSystem.moveAsync({ from: tmp, to: destUri });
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

// Per-space download serialization + deduplication for concurrent auto downloads.
const spaceDownloadLocks = new Map<string, Promise<unknown>>();
const inflightAutoDownloads = new Map<string, Promise<{ manifest: Manifest; changed: boolean }>>();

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
  let changed = false;
  const detail = await client.getSpace(spaceId);
  const manifest = toManifest(detail);
  const local = await readManifest(spaceId);
  const rebuilt = local !== null && local.reconstruction.created_at !== manifest.reconstruction.created_at;
  await ensureDir(spaceDir(spaceId));

  // Re-reconstruction may switch formats (scene.ply -> scene.spz): drop the superseded files.
  if (local && local.assets.splat !== manifest.assets.splat) {
    await deleteLocal(spaceId, local.assets.splat);
    changed = true;
  }
  if (local && local.assets.ambient_audio && local.assets.ambient_audio !== manifest.assets.ambient_audio) {
    await deleteLocal(spaceId, local.assets.ambient_audio);
    changed = true;
  }

  // Lightweight metadata: always mirrored.
  const light: Array<{ rel: string | null; remote: string | null }> = [
    { rel: manifest.assets.cover, remote: detail.urls.cover },
    { rel: manifest.assets.ambient_audio, remote: detail.urls.ambient_audio },
  ];
  for (const a of light) {
    if (!a.rel || !a.remote || !isSafeRelativePath(a.rel)) continue;
    const dest = spaceFileUri(spaceId, a.rel);
    if (force || rebuilt || !(await fileExists(dest))) {
      await download(client, a.remote, dest);
      changed = true;
    }
  }

  // Splat: size-gated in auto mode.
  const splatRel = manifest.assets.splat;
  if (isSafeRelativePath(splatRel) && detail.urls.splat) {
    const dest = spaceFileUri(spaceId, splatRel);
    const have = await fileExists(dest);
    if (force || rebuilt || !have) {
      let allowed = splatMode === 'always';
      let size: number | null = null;
      if (!allowed) {
        size = await probeRemoteSize(client, detail.urls.splat);
        if (size === null && !/\.spz$/i.test(splatRel)) {
          size = manifest.reconstruction.splat_count * PLY_BYTES_PER_SPLAT;
        }
        allowed = size === null || size <= AUTO_SPLAT_MAX_BYTES;
      }
      if (allowed) {
        syncStore.set({ downloading: spaceId });
        try {
          await download(client, detail.urls.splat, dest, opts.onProgress, opts.cancel);
        } finally {
          syncStore.set({ downloading: null });
        }
        changed = true;
        setDeferred(spaceId, null);
      } else {
        // Stale geometry no longer matches the rebuilt camera / pins: don't show it.
        if (rebuilt && have) {
          await deleteLocal(spaceId, splatRel);
          changed = true;
        }
        setDeferred(spaceId, size);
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
    try {
      await download(client, vaultPath(spaceId, photo), spaceFileUri(spaceId, photo));
      changed = true;
    } catch {
      // A missing attachment must not block the whole space from being cached.
    }
  }
  let finalManifest = manifest;
  await withSpaceLock(spaceId, async () => {
    // Re-check dirty state under lock right before overwriting manifest.json so edits made
    // while assets were downloading are never clobbered.
    if ((await dirtySpaceIds()).has(spaceId)) {
      finalManifest = (await readManifest(spaceId)) ?? manifest;
      return;
    }
    if (await writeManifestIfChanged(manifest)) changed = true;
    try {
      const pending = new Set((await listPendingAttachments(spaceId)).map((r) => r.localPath));
      if ((await pruneAttachments(manifest, pending)) > 0) changed = true;
    } catch {
      // Pruning is housekeeping only.
    }
  });
  return { manifest: finalManifest, changed };
}

export interface PullResult {
  failures: string[];
  /** True when any local Vault file changed (caller bumps the gallery once). */
  changed: boolean;
}

/** Returns non-fatal per-space failures; throws only when the node becomes unreachable. */
export async function pullSpaces(client: ApiClient): Promise<PullResult> {
  const list = await client.listSpaces();
  if (!sameJson(syncStore.get().remote, list.spaces)) syncStore.set({ remote: list.spaces });
  const dirty = await dirtySpaceIds();
  const failures: string[] = [];
  let changed = false;
  for (const summary of list.spaces) {
    if (dirty.has(summary.id)) continue;
    // downloadSpace only fetches JSON + files that are missing or were re-reconstructed,
    // so running it for every space keeps desktop-side pin/title edits in sync cheaply.
    try {
      if ((await downloadSpaceTracked(client, summary.id)).changed) changed = true;
    } catch (e) {
      if (isTransient(e)) throw toApiError(e);
      failures.push(`${summary.title}: ${toApiError(e).message}`);
    }
  }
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
  if (syncing) return syncing;
  syncing = (async () => {
    const client = getClient();
    if (!client || !isOnline()) return;
    syncStore.set({ syncing: true, lastError: null });
    let changed = false;
    try {
      const push = await pushDirty(client);
      changed = push.pushed > 0 || push.dropped.length > 0;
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

/**
 * Deletes a space from the phone and (optionally) from the paired node via
 * `DELETE /api/spaces/{id}`. A 404 on the node counts as already deleted; 409 ERR_SPACE_BUSY
 * (active reconstruction) is rethrown untouched so the caller can explain it.
 */
export async function deleteSpace(spaceId: string, opts: { remote: boolean }): Promise<void> {
  if (opts.remote) {
    const client = getClient();
    if (!client || !isOnline()) throw new Error('节点离线，无法删除电脑上的副本');
    try {
      await client.deleteSpace(spaceId);
    } catch (e) {
      if (!isNotFound(e)) throw toApiError(e);
    }
    syncStore.set((prev) => ({ remote: prev.remote.filter((r) => r.id !== spaceId) }));
  }
  await deleteSpaceCache(spaceId);
  await clearAllForSpace(spaceId);
  clearAttachmentRemaps(spaceId);
  setDeferred(spaceId, null);
  bumpVault();
}

// ---------------------------------------------------------------------------
// gallery
// ---------------------------------------------------------------------------

/**
 * Builds every gallery card (local Vault entries + remote-only summaries). Search filtering is
 * done in memory by the screen (`filterGallery`), so typing never touches the disk.
 */
export async function loadGallery(): Promise<GalleryItem[]> {
  const [manifests, dirty] = await Promise.all([listLocalManifests(), dirtySpaceIds()]);
  const client = getClient();
  const { deferredSplatBytes: deferred, remote } = syncStore.get();
  const remoteById = new Map(remote.map((r) => [r.id, r] as const));

  const localItems = await Promise.all(
    manifests.map(async (m): Promise<GalleryItem> => {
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

export async function pollJobs(): Promise<void> {
  const client = getClient();
  if (!client || !isOnline()) return;
  try {
    const { jobs } = await client.listJobs({ limit: 20 });
    // Identical poll results must not re-render the queue / tab badge.
    if (!sameJson(syncStore.get().jobs, jobs)) syncStore.set({ jobs });
    for (const job of jobs) {
      if (ACTIVE_JOB_STATES.includes(job.status)) {
        seenActive.add(job.job_id);
        continue;
      }
      const ownTask = uploadStore.get().tasks.some((t) => t.jobId === job.job_id);
      if (job.status === 'COMPLETED' && (seenActive.has(job.job_id) || ownTask)) {
        seenActive.delete(job.job_id);
        await releaseTasksForJob(job.job_id);
        try {
          await downloadSpace(client, job.space_id);
          bumpVault();
        } catch {
          // Picked up again on the next pull-to-refresh.
        }
      } else if (job.status !== 'COMPLETED') {
        seenActive.delete(job.job_id);
      }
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
  const waiting = uploadStore.get().tasks.some((t) => t.status === 'completed');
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
    seenActive.clear();
    syncStore.set({ remote: [], jobs: [], deferredSplatBytes: {}, lastError: null });
  });
  AppState.addEventListener('change', (s: AppStateStatus) => {
    appActive = s === 'active';
    if (appActive) {
      void pollJobs().finally(scheduleJobs);
    } else {
      stopJobs();
    }
  });
  scheduleJobs();
}
