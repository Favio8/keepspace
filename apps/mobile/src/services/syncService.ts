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
 *  pull (second): compare server snapshot IDs with the last verified local index. Refresh
 *                 changed manifests and audit unchanged assets periodically, then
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
  cachePolicies,
  confirmOldDeletes,
  getPinBatch,
  manualCacheOnly,
  noteCacheChecked,
  setCacheManual,
  storePinBatch,
  type PinBatch,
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
  commitDocument,
  deleteSpaceAssets as deleteLocalSpaceAssets,
  deleteSpaceCache,
  ensureDir,
  fileExists,
  isSafeRelativePath,
  listLocalManifests,
  mapVaultItems,
  localCoverUri,
  localAsset,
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
  MANIFEST_LIMITS,
  type SpaceDetail,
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
  mergeDraft,
  recordAttachmentRemap,
  resolveAttachmentRemap,
  withSpaceLock,
} from '../utils/spaceLock';
import { ApiError, toApiError, type ApiClient } from './apiClient';
import {
  getClient,
  isCaptureActive,
  isOnline,
  onNodeOnline,
  onNodeUnpair,
  reportUnauthorized,
} from './nodeService';
import { onUploadArchived, releaseTasksForSpace, retainTasksForJob, uploadStore } from './uploadQueue';

export { recordAttachmentRemap, resolveAttachmentRemap, withSpaceLock };

/** Larger source models are downloaded on demand as phone-sized copies. */
export const AUTO_SPLAT_MAX_BYTES = 32 * 1024 * 1024;
let mobilePointBudget: 250000 | 500000 = 500000;
export function configureMobileBudget(lowMemoryDevice: boolean): void {
  mobilePointBudget = lowMemoryDevice ? 250000 : 500000;
}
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
  conflicts: Record<string, ('camera' | 'meta')[]>;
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
  conflicts: {},
});

function flagConflict(id: string, kind: 'camera' | 'meta', active: boolean): void {
  const previous = syncStore.get().conflicts;
  const kinds = previous[id] ?? [];
  if (kinds.includes(kind) === active) return;
  const next = { ...previous };
  if (active) next[id] = [...kinds, kind];
  else if (kinds.length > 1) next[id] = kinds.filter(v => v !== kind);
  else delete next[id];
  syncStore.set({ conflicts: next });
}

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
  return (
    err.status === 401 || err.code === 'ERR_UNAUTHORIZED' || err.status === 429 || err.code === 'ERR_RATE_LIMITED'
  );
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
      const referenced = [...manifest.pins, ...(manifest.pending_pins ?? [])].some((p) =>
        p.photos.includes(row.localPath),
      );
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
        if (!isSafeRelativePath(res.path) || !res.path.startsWith('attachments/'))
          throw new Error('照片未确认归档');
        if (res.path !== row.localPath) {
          // Align the local file name with the Worker's canonical path, record the remap so any
          // in-flight pin edit holding the old path does not delete or break it, then rewrite pins.
          if (await fileExists(uri)) {
            await renameAttachment(spaceId, row.localPath, res.path);
          }
          recordAttachmentRemap(spaceId, row.localPath, res.path);
          await updateManifest(spaceId, (m) => ({
            ...m,
            pending_pins: m.pending_pins?.map((p) => ({
              ...p,
              photos: p.photos.map((ph) => (ph === row.localPath ? res.path : ph)),
            })),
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

function isRollback(local: Manifest, remote: Pick<Manifest, 'revision' | 'snapshot_id'>): boolean {
  return (
    (local.revision ?? 0) > (remote.revision ?? 0) ||
    !!(
      local.snapshot_id &&
      remote.snapshot_id &&
      local.revision === remote.revision &&
      local.snapshot_id !== remote.snapshot_id
    )
  );
}

function sameGeneration(a: Manifest, b: Manifest): boolean {
  return (
    (a.coordinate_frame_id ?? 'legacy') === (b.coordinate_frame_id ?? 'legacy') &&
    a.model_version === b.model_version &&
    a.assets.splat === b.assets.splat &&
    a.reconstruction.created_at === b.reconstruction.created_at
  );
}

/** Drafts occupy no server slots. A desktop deletion must still reach the phone
 * so the user can promote a draft without deleting another pin locally. */
async function onlyDraftOperations(m: Manifest): Promise<boolean> {
  const ids = new Set(m.pending_pins?.map((pin) => pin.id));
  if (!ids.size) return false;
  const [batch, rows] = await Promise.all([getPinBatch(m.id), listPinChanges(m.id)]);
  return !batch && rows.length === ids.size && rows.every((row) => row.op === 'upsert' && ids.has(row.pinId));
}

function carryDrafts(current: Manifest, next: Manifest): void {
  next.pending_pins = current.pending_pins;
  const frame = next.coordinate_frame_id ?? 'legacy';
  for (const draft of current.pending_pins ?? []) {
    const from = current.unplaced_pins?.[draft.id] ?? current.coordinate_frame_id ?? 'legacy';
    if (from !== frame) {
      next.unplaced_pins ??= {};
      next.unplaced_pins[draft.id] = from;
    }
  }
}

async function pinSnapshot(spaceId: string, row: PendingSyncRow): Promise<PinBatch | null> {
  const m = await readManifest(spaceId);
  if (!m) throw new Error('本地空间暂不可读，已保留待同步修改');
  const existing = await getPinBatch(spaceId);
  if (existing) return existing; // replay the exact immutable payload after a lost response
  const pending = new Set((await listPendingAttachments(spaceId)).map((a) => a.localPath));
  if (m.pins.some((p) => p.photos.some((ph) => pending.has(ph)))) return null;
  const log = await listPinChanges(spaceId);
  const drafts = new Set(m.pending_pins?.map((p) => p.id));
  const changes: PinBatch['changes'] = [];
  const operations: PinChangeRow[] = log.length
    ? log
    : m.pins.map((p) => ({ pinId: p.id, op: 'upsert', rev: row.rev, updatedAt: row.updatedAt }));
  for (const entry of operations) {
    if (drafts.has(entry.pinId)) continue;
    const id = entry.pinId;
    const before = entry.before !== undefined ? entry.before : m.base_pins?.find((p) => p.id === id);
    if (entry.op === 'delete' && before === undefined) {
      throw new Error('旧版离线删除缺少原始记录，请在节点设置中确认');
    }
    const after = entry.op === 'delete' ? null : m.pins.find((p) => p.id === id);
    if (after === undefined) throw new Error('找不到待同步的锚点，操作记录已保留');
    changes.push({
      id,
      ...(entry.reposition ? { reposition: true } : {}),
      operation_id: entry.operationId ?? randomId('op', 32),
      source_frame: entry.frame ?? m.unplaced_pins?.[id] ?? m.coordinate_frame_id ?? 'legacy',
      before: before ?? null,
      after,
    });
  }
  if (!changes.length) return null;
  // Long offline sessions may contain more operations than the API limit.
  // Commit deletes first so later inserts can reuse the freed slots.
  changes.sort((a, b) => Number(!!a.after) - Number(!!b.after));
  const batch = { rev: log.reduce((max, c) => Math.max(max, c.rev), row.rev), changes: changes.slice(0, 200) };
  await storePinBatch(spaceId, batch);
  return batch;
}

/** A pending edit follows the copy returned for its predecessor, never an unrelated primary pin. */
async function acceptPinBatch(spaceId: string, batch: PinBatch, remote: SpaceDetail): Promise<void> {
  const m = await readManifest(spaceId);
  if (!m) throw new Error('本地空间暂不可读，回执已保留');
  const mapping = new Map<string, { id: string; before: MemoryPin | null }>();
  for (const op of batch.changes) {
    const ack = remote.applied_changes?.[op.operation_id];
    const allowed = op.after ? ['applied', 'conflict'] : ['deleted', 'kept_remote'];
    if (
      !ack?.pin_id ||
      !allowed.includes(ack.outcome) ||
      (ack.outcome === 'conflict' ? !ack.pin_id.startsWith('conflict_') : ack.pin_id !== op.id)
    ) {
      throw new Error('电脑尚未逐项确认锚点，请更新节点，手机编辑已保留');
    }
    const before = op.after && { ...op.after, id: ack.pin_id };
    mapping.set(op.id, { id: ack.pin_id, before });
  }
  const remap = (p: MemoryPin) => ({ ...p, id: mapping.get(p.id)?.id ?? p.id });
  const remaining = (await listPinChanges(spaceId))
    .filter((r) => r.rev > batch.rev || !mapping.has(r.pinId))
    .map((r) => {
      const dest = mapping.get(r.pinId);
      return dest ? { ...r, pinId: dest.id, before: dest.before } : r;
    });
  const compatible = sameGeneration(m, remote);
  const active = m.pins.map(remap);
  const drafts = (m.pending_pins ?? []).map(remap);
  const after = compatible ? mergePins(active, remote.pins, changeMap(remaining)) : active;
  const pending = { ...(compatible ? remote.unplaced_pins : m.unplaced_pins) };
  if (!compatible) {
    for (const [id, dest] of mapping) {
      if (id !== dest.id && pending[id]) {
        pending[dest.id] = pending[id];
        delete pending[id];
      }
    }
  }
  for (const edit of remaining) {
    if (edit.frame && edit.frame !== (m.coordinate_frame_id ?? 'legacy')) pending[edit.pinId] = edit.frame;
  }
  // An acknowledged server snapshot may already be full. Preserve overflow separately,
  // including the operation and photo references, until the user makes room.
  const pins: MemoryPin[] = [];
  for (const pin of after) {
    if (pins.length < MANIFEST_LIMITS.pinsMax) pins.push(pin);
    else drafts.push(pin);
  }
  const submitted = m.pins.map((p) => mapping.get(p.id)?.before ?? p);
  const doc = {
    ...m,
    pins,
    pending_pins: drafts,
    unplaced_pins: pending,
    base_pins: compatible ? remote.pins : submitted,
  };
  // Never mix a remote model's camera or position frame into the current local scene.
  // A full, verified pull will advance the local snapshot.
  await commitDocument(doc, { batchDone: true, remaining });
}

async function parkRejectedPins(spaceId: string, batch: PinBatch, remote: SpaceDetail): Promise<void> {
  const m = await readManifest(spaceId);
  if (!m) throw new Error('请保留待同步的锚点');
  const entries = await listPinChanges(spaceId);
  // A v1 journal only marked the space dirty. Reconstitute its exact outstanding
  // operations before splitting an overflow batch. Newer edits take precedence.
  const logged = new Set(entries.map(entry => entry.pinId));
  for (const op of batch.changes) {
    if (logged.has(op.id)) continue;
    const accepted = remote.pins.find(p => p.id === op.id);
    if (op.after && accepted && sameJson(op.after, accepted)) continue;
    entries.push({
      pinId: op.id, op: op.after ? 'upsert' : 'delete', operationId: op.operation_id,
      before: op.before, frame: op.source_frame, reposition: op.reposition,
      rev: batch.rev, updatedAt: new Date().toISOString(),
    });
  }
  const extra = [...(m.pending_pins ?? [])];
  const compatible = sameGeneration(m, remote);
  const pending = { ...(compatible ? remote.unplaced_pins : m.unplaced_pins) };
  const keep = new Map(m.pins.map((p) => [p.id, p]));
  for (const op of batch.changes) {
    const pin = keep.get(op.id);
    const server = remote.pins.find((p) => p.id === op.id);
    if (!pin || !op.after) continue;
    // Independent changes need no additional slot. Keep their original baseline
    // and operation ID so they can still be committed while the space is full.
    if (server && (sameJson(server, op.after) || (op.before && mergeDraft(op.before, op.after, server)))) continue;
    if (!server) {
      extra.push(pin);
      keep.delete(op.id);
    } else {
      const id = randomId('conflict_local', 24);
      extra.push({ ...pin, id });
      if (compatible) keep.set(op.id, server);
      else if (op.before) keep.set(op.id, op.before);
      else keep.delete(op.id);
      const entry = entries.find((e) => e.pinId === op.id);
      if (entry) Object.assign(entry, { pinId: id, before: null, operationId: randomId('op', 32) });
    }
  }
  for (const edit of entries) {
    if (edit.frame && edit.frame !== (m.coordinate_frame_id ?? 'legacy')) pending[edit.pinId] = edit.frame;
  }
  // Show the actual occupied slots, including a desktop insert that caused
  // this rejection. Preserve any further inserts made while PATCH was in flight.
  const visible = [...keep.values()];
  const active = compatible ? mergePins(visible, remote.pins, changeMap(entries)) : visible;
  const pins: MemoryPin[] = [];
  for (const pin of active) {
    if (pins.length < MANIFEST_LIMITS.pinsMax) pins.push(pin);
    else extra.push(pin);
  }
  await commitDocument(
    { ...m, pins, unplaced_pins: pending, pending_pins: extra },
    { batchDone: true, remaining: entries },
  );
}

async function pushPins(client: ApiClient, spaceId: string, row: PendingSyncRow): Promise<boolean> {
  const batch = await withSpaceLock(spaceId, () => pinSnapshot(spaceId, row));
  if (!batch) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remote = await client.getSpace(spaceId);
    if (remote.revision === undefined || !remote.snapshot_id) throw new Error('请更新电脑节点以安全合并修改');
    try {
      const response = await client.patchPins(spaceId, { changes: batch.changes, base_revision: remote.revision });
      await withSpaceLock(spaceId, () => acceptPinBatch(spaceId, batch, response));
      return true;
    } catch (error) {
      const code = toApiError(error).code;
      if (code === 'ERR_REVISION_CONFLICT' && !attempt) continue;
      if (code === 'ERR_PIN_LIMIT_EXCEEDED') {
        await withSpaceLock(spaceId, () => parkRejectedPins(spaceId, batch, remote));
        bumpVault();
        throw new Error('已达 100 个锚点，新增内容保存在锚点列表的待处理草稿中');
      }
      throw error;
    }
  }
  return false;
}

export async function resolveLegacyDeletes(id: string, keepDeletion: boolean): Promise<void> {
  const client = getClient();
  if (!client?.owns(id) || !isOnline()) throw new Error('请连接原节点');
  const remote = await client.getSpace(id);
  await withSpaceLock(id, () => confirmOldDeletes(id, remote.pins, keepDeletion));
  bumpVault();
  await syncAll();
}

/** Pushes one space. Throws on failure; the caller decides whether that is fatal. */
async function pushSpace(client: ApiClient, spaceId: string, rows: PendingSyncRow[]): Promise<number> {
  let pushed = await pushAttachments(client, spaceId);
  const manifest = await readManifest(spaceId);
  if (!manifest) {
    throw new Error('无法读取本地空间，待同步修改已保留');
  }
  // A camera conflict must not prevent independent title or pin changes.
  const conflicts: string[] = [];
  for (const row of rows) {
    if (row.kind === 'pins') {
      const ok = await pushPins(client, spaceId, row);
      if (!ok) continue;
    } else {
      const latest = await withSpaceLock(spaceId, () => readManifest(spaceId));
      if (!latest) throw new Error('本地空间不可读');
      const camera = row.kind === 'camera';
      const base = camera ? latest.base_camera : latest.base_title;
      const target = camera ? latest.initial_camera : latest.title;
      let saved: SpaceDetail | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const remote = await client.getSpace(spaceId);
        const current = camera ? remote.initial_camera : remote.title;
        const newFrame = camera && (remote.coordinate_frame_id ?? 'legacy') !== (latest.coordinate_frame_id ?? 'legacy');
        if (newFrame || (!sameJson(current, target) && !sameJson(current, base) &&
            (base !== undefined || remote.revision !== latest.revision))) {
          conflicts.push(newFrame ? '重建后需重新选择视角' : (camera ? '视角' : '标题') + '有不同版本');
          flagConflict(spaceId, row.kind, true);
          break;
        }
        try {
          saved = sameJson(current, target) ? remote : await client.patchSpace(spaceId, {
            base_revision: remote.revision,
            ...(camera ? { initial_camera: latest.initial_camera } : { title: latest.title }),
          });
          break;
        } catch (e) {
          if (!attempt && toApiError(e).code === 'ERR_REVISION_CONFLICT') continue;
          throw e;
        }
      }
      if (!saved) continue;
      const confirmed = saved;
      await withSpaceLock(spaceId, () =>
        updateManifest(spaceId, (m) => ({
          ...m,
          ...(camera ? { base_camera: confirmed.initial_camera } : { base_title: confirmed.title }),
        })),
      );
      flagConflict(spaceId, row.kind, false);
    }
    if (row.kind !== 'pins') await clearDirty(spaceId, row.kind, row.rev);
    pushed += 1;
  }
  if (conflicts.length) throw new Error(conflicts.join('、') + '，请在设置中选择要保留的内容');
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

async function fileDigest(uri: string, actualSize: number, cancel?: CancelToken): Promise<string> {
  const hash = new Sha256();
  const buf = new Uint8Array(512 * 1024);
  for (let position = 0; position < actualSize; position += buf.length) {
    if (cancel?.cancelled) throw new DownloadCancelledError();
    const length = Math.min(actualSize - position, buf.length);
    const data = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length,
    });
    if (decodeBase64Into(data, buf, 0) !== length) throw new Error('模型读取不完整');
    hash.update(buf.subarray(0, length));
  }
  return hash.digestHex();
}

async function download(
  client: ApiClient,
  remotePath: string,
  destUri: string,
  onProgress?: (p: TransferProgress) => void,
  cancel?: CancelToken,
  digest?: string | null,
  mobileCopy = false,
): Promise<Manifest['mobile_copy']> {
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
      const task = FileSystem.createDownloadResumable(client.resolve(remotePath), tmp, { headers }, (d) => {
        const total = d.totalBytesExpectedToWrite > 0 ? d.totalBytesExpectedToWrite : null;
        onProgress?.({
          fraction: total ? Math.min(1, d.totalBytesWritten / total) : null,
          written: d.totalBytesWritten,
          total,
        });
      });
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
      throw new ApiError(
        0,
        'ERR_DOWNLOAD_FAILED',
        `下载文件不完整（${actualSize}/${expectedLen} 字节）: ${remotePath}`,
      );
    }
    let variant: Manifest['mobile_copy'];
    if (mobileCopy) {
      const headers = Object.fromEntries(Object.entries(res.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const count = Number(headers['x-model-count']);
      digest = String(headers['x-model-sha256'] ?? '');
      if (
        !/^[a-f0-9]{64}$/.test(digest) ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > 500000 ||
        actualSize > AUTO_SPLAT_MAX_BYTES
      )
        throw new Error('手机副本缺少有效的校验信息');
      variant = { count, sha256: digest };
    }
    if (digest) {
      if ((await fileDigest(tmp, actualSize, cancel)) !== digest) throw new Error('模型校验失败，已保留旧版本');
    }
    if (cancel?.cancelled) throw new DownloadCancelledError();
    try {
      // Promote the verified file without unlinking the old destination first.
      await FileSystem.moveAsync({ from: tmp, to: destUri });
    } catch {
      // Never remove a known good copy after a failed move.
      throw new Error('缓存更新失败，已保留旧文件');
    }
    promoted = true;
    return variant;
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
  /** Verify the contents, including an existing mobile derivative. */
  audit?: boolean;
  compact?: boolean;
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

function registerDownloadCancel(
  spaceId: string,
  parent?: CancelToken,
): { handle: CancelHandle; dispose: () => void } {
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
    if (!Number.isFinite(free) || free < 0) return;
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
export async function downloadSpace(
  client: ApiClient,
  spaceId: string,
  opts: DownloadOptions = {},
): Promise<Manifest> {
  if (opts.splat === 'always') {
    if (spaceId.startsWith('local~') || !client.owns(spaceId)) throw new Error('请连接此空间的原计算设备');
    if ((await dirtySpaceIds()).has(spaceId)) {
      if (isOnline()) await syncAll();
      if (opts.cancel?.cancelled) throw new DownloadCancelledError();
      if ((await dirtySpaceIds()).has(spaceId)) {
        const m = await readManifest(spaceId);
        if (!m || !(await onlyDraftOperations(m)) || (await dirtyKindsForSpace(spaceId)).size !== 1 ||
            (await listPendingAttachments(spaceId)).length) {
          throw new Error('本机仍有未同步的编辑，请先在设置中处理，再更新模型');
        }
      }
    }
  }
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
  let stagedPaths: string[] = [];
  try {
    if (dlCancel.cancelled) throw new DownloadCancelledError();
    const detail = await client.getSpace(spaceId);
    if (dlCancel.cancelled) throw new DownloadCancelledError();
    const manifest = toManifest(detail);
    const local = await readManifest(spaceId);
    const rebuilt = !!local && (!sameGeneration(local, manifest) || local.model_sha256 !== manifest.model_sha256);
    if (!force && local && isRollback(local, manifest))
      throw new Error('电脑可能恢复了旧备份，保留手机版本。请在节点设置中确认重下');
    // Read policy inside the download lock. A clear may have finished after listSpaces().
    const manual = splatMode === 'auto' && !force && (await manualCacheOnly(spaceId));
    const expected = local?.mobile_copy?.sha256 ?? local?.model_sha256;
    let repair = false;
    if (local && !rebuilt && !manual && !force && opts.audit && expected) {
      const uri = spaceFileUri(spaceId, localAsset(local, 'splat'));
      const info = await FileSystem.getInfoAsync(uri);
      if (info.exists && !info.isDirectory)
        repair = !info.size || (await fileDigest(uri, info.size, dlCancel)) !== expected;
    }
    const stage = !!local && (force || rebuilt || repair);
    if (stage) {
      const prefix = 'offline/' + randomId('gen', 24) + '/';
      manifest.cached_assets = {};
      for (const key of ['splat', 'cover', 'ambient_audio'] as const) {
        const relative = manifest.assets[key];
        if (relative) manifest.cached_assets[key] = prefix + relative;
      }
      stagedPaths = Object.values(manifest.cached_assets);
    } else if (local) {
      manifest.cached_assets = local.cached_assets;
      manifest.mobile_copy = local.mobile_copy;
    }
    let complete = true;
    await ensureDir(spaceDir(spaceId));

    // Splat: size-gated in auto mode, with free-disk pre-check before downloading.
    const splatRel = localAsset(manifest, 'splat');
    if (!manual && isSafeRelativePath(splatRel) && detail.urls.splat) {
      const dest = spaceFileUri(spaceId, splatRel);
      const have = await hasLocalSplat(manifest);
      if (stage || !have) {
        let allowed = splatMode === 'always' || repair;
        let size: number | null = syncStore.get().deferredSplatBytes[spaceId] ?? null;
        if (!allowed || size === null) {
          size = await probeRemoteSize(client, detail.urls.splat);
          if (size === null && !/\.spz$/i.test(splatRel)) {
            size = manifest.reconstruction.splat_count * PLY_BYTES_PER_SPLAT;
          }
          if (!allowed) allowed = size !== null && size <= AUTO_SPLAT_MAX_BYTES;
        }
        if (allowed) {
          // Android low-RAM devices cannot retain a 500k copy in the decoder.
          // Request one derivation from the master instead of dropping detail twice.
          const maxPoints = mobilePointBudget;
          const useMobile = !!manifest.snapshot_id && (!!opts.compact || size === null || size > AUTO_SPLAT_MAX_BYTES ||
            (maxPoints === 250000 && manifest.reconstruction.splat_count > maxPoints));
          await assertEnoughDiskSpace(useMobile ? AUTO_SPLAT_MAX_BYTES : size);
          setDownloading(spaceId, true);
          try {
            const url = useMobile
              ? '/api/spaces/' +
                encodeURIComponent(client.remoteId(spaceId)) +
                '/mobile-model?snapshot=' +
                encodeURIComponent(manifest.snapshot_id!) + '&max_points=' + maxPoints
              : detail.urls.splat;
            manifest.mobile_copy = await download(
              client,
              url,
              dest,
              opts.onProgress,
              dlCancel,
              manifest.model_sha256,
              useMobile,
            );
          } finally {
            setDownloading(spaceId, false);
          }
          changed = true;
          setDeferred(spaceId, null);
        } else {
          setDeferred(spaceId, size);
          if (local && (await hasLocalSplat(local))) {
            await noteCacheChecked(spaceId, manifest.snapshot_id);
            return { manifest: local, changed: false };
          }
        }
      } else {
        setDeferred(spaceId, null);
      }
    }

    // Lightweight metadata: always mirrored.
    const light: Array<{ rel: string | null; remote: string | null }> = [
      { rel: localAsset(manifest, 'cover'), remote: detail.urls.cover },
      { rel: manual ? null : localAsset(manifest, 'ambient_audio'), remote: detail.urls.ambient_audio },
    ];
    for (const a of light) {
      if (!a.rel || !a.remote || !isSafeRelativePath(a.rel)) continue;
      const dest = spaceFileUri(spaceId, a.rel);
      if (force || rebuilt || !(await fileExists(dest))) {
        await download(client, a.remote, dest, undefined, dlCancel);
        changed = true;
      }
    }

    // Pin photos: existence checks in parallel, downloads only for what is missing.
    const photos = [...new Set(manifest.pins.flatMap((pin) => pin.photos).filter(isSafeRelativePath))];
    const missing = force
      ? photos
      : (
          await mapVaultItems(photos, async (p) => ((await fileExists(spaceFileUri(spaceId, p))) ? null : p))
        ).filter((p): p is string => p !== null);
    for (const photo of missing) {
      if (dlCancel.cancelled) throw new DownloadCancelledError();
      try {
        await download(
          client,
          vaultPath(client.remoteId(spaceId), photo),
          spaceFileUri(spaceId, photo),
          undefined,
          dlCancel,
        );
        changed = true;
      } catch (e) {
        if (isDownloadCancelled(e)) throw e;
        complete = false;
        // Missing photos trigger another incremental pass instead of marking a complete cache.
      }
    }

    let finalManifest = manifest;
    await withSpaceLock(spaceId, async () => {
      if (dlCancel.cancelled) throw new DownloadCancelledError();
      // Keep a single version of the scene visible until all of its assets are ready.
      const [dirtyKinds, pendingAtts] = await Promise.all([
        dirtyKindsForSpace(spaceId),
        listPendingAttachments(spaceId),
      ]);
      const isDirty = dirtyKinds.size > 0 || pendingAtts.length > 0;
      const current = await readManifest(spaceId);
      if (isDirty && !current) throw new Error('本地有未同步的记录，暂缓更新');
      if (
        current &&
        (!sameJson(current, local) || (!force && (current.revision ?? 0) > (manifest.revision ?? 0)))
      ) {
        finalManifest = current;
        return;
      }
      if (current && (isDirty || current.pending_pins?.length)) {
        // Recheck after network I/O, under the same lock as savePin and promoteDraft.
        // A live edit, in-flight operation or pending photo still owns the local scene.
        if (
          pendingAtts.length ||
          dirtyKinds.size !== 1 ||
          !dirtyKinds.has('pins') ||
          !(await onlyDraftOperations(current))
        ) {
          finalManifest = current;
          return;
        }
        carryDrafts(current, manifest);
      }
      if (splatMode === 'always' && !(await hasLocalSplat(manifest))) throw new Error('模型未能完整缓存');
      if (await writeManifestIfChanged(manifest)) changed = true;
      stagedPaths = [];
      if (splatMode === 'always') await setCacheManual(spaceId, false);
      await noteCacheChecked(spaceId, complete ? manifest.snapshot_id : undefined);
      try {
        const pending = new Set(pendingAtts.map((r) => r.localPath));
        if ((await pruneAttachments(manifest, pending)) > 0) changed = true;
      } catch {
        // Pruning is housekeeping only.
      }
    });
    if (local && finalManifest === manifest) {
      // A staged replacement may keep the same remote name. Only paths used by
      // the committed local generation are still live on this device.
      const keys = ['splat', 'ambient_audio', 'cover'] as const;
      const live = new Set([
        ...keys.map((key) => localAsset(manifest, key)),
        manifest.assets.raw_video,
        ...manifest.pins.flatMap((pin) => pin.photos),
        ...(manifest.pending_pins ?? []).flatMap((pin) => pin.photos),
      ]);
      for (const key of keys) {
        const old = localAsset(local, key);
        if (old && !live.has(old)) await deleteLocal(spaceId, old);
      }
    }
    if (
      splatMode === 'always' &&
      ((finalManifest !== manifest && (force || !sameGeneration(finalManifest, manifest))) ||
        !(await hasLocalSplat(finalManifest)))
    ) {
      throw new Error('本地内容已变化，未切换版本，请完成同步后重试');
    }
    return { manifest: finalManifest, changed };
  } finally {
    disposeCancel();
    for (const path of stagedPaths) await deleteLocal(spaceId, path);
  }
}

export interface PullResult {
  failures: string[];
  /** True when any local Vault file changed (caller bumps the gallery once). */
  changed: boolean;
}

/** Returns non-fatal per-space failures; throws only when the node becomes unreachable or auth fails. */
export async function pullSpaces(client: ApiClient, full = false): Promise<PullResult> {
  const list = await client.listSpaces();
  if (client.nodeId !== getClient()?.nodeId) return { failures: [], changed: false };
  if (!sameJson(syncStore.get().remote, list.spaces)) syncStore.set({ remote: list.spaces });
  const [dirty, policies] = await Promise.all([dirtySpaceIds(), cachePolicies()]);
  const now = Date.now();
  const candidates = list.spaces.filter((s) => {
    const record = policies.get(s.id);
    return (
      full ||
      !s.snapshot_id ||
      record?.snapshot !== s.snapshot_id ||
      now < record.checked ||
      now - record.checked >= 24 * 60 * 60 * 1000
    );
  });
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
        if (dirty.has(summary.id)) {
          const local = await readManifest(summary.id);
          if (!local || !(await onlyDraftOperations(local))) continue;
          const kinds = await dirtyKindsForSpace(summary.id);
          if (kinds.size !== 1 || !kinds.has('pins') || (await listPendingAttachments(summary.id)).length)
            continue;
        }
        const policy = policies.get(summary.id);
        const audit = full || (!!policy && (now < policy.checked || now - policy.checked >= 24 * 60 * 60 * 1000));
        if ((await downloadSpaceTracked(client, summary.id, { audit })).changed) changed = true;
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
let fullScanRequested = false;

/** If a sync run is currently in flight, schedule one follow-up pass as soon as it finishes. */
export function requestResyncIfBusy(): void {
  if (syncing !== null) resyncRequested = true;
}

/** Push local edits first, then pull. Safe to call often; concurrent calls share one run. */
export function syncAll(full = false): Promise<void> {
  fullScanRequested ||= full;
  if (syncing) {
    resyncRequested = true;
    return syncing;
  }
  if (!isOnline() || !getClient()) return Promise.resolve();
  syncing = (async () => {
    const client = getClient();
    if (!client || !isOnline()) return;
    syncStore.set({ syncing: true, lastError: null });
    let changed = false;
    try {
      const push = await pushDirty(client);
      changed = push.pushed > 0;
      const scan = fullScanRequested;
      fullScanRequested = false;
      const pull = await pullSpaces(client, scan);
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
export async function resolveMetadata(spaceId: string, keepLocal: boolean, kind: 'camera' | 'meta'): Promise<void> {
  const client = getClient();
  if (!client?.owns(spaceId) || !isOnline()) throw new Error('请先连接原节点');
  const pending = (await listPendingSync()).filter((r) => r.spaceId === spaceId && r.kind === kind);
  const remote = await client.getSpace(spaceId);
  await withSpaceLock(spaceId, async () => {
    const dirty = await listPendingSync();
    for (const row of pending) {
      if (!dirty.some((r) => r.rev === row.rev && r.kind === row.kind && r.spaceId === spaceId)) continue;
      const camera = row.kind === 'camera';
      await updateManifest(spaceId, (m) => {
        if (keepLocal && camera && (m.coordinate_frame_id ?? null) !== (remote.coordinate_frame_id ?? null))
          throw new Error('无法把旧视角用于新坐标，请选择电脑版本后重新设置');
        if (camera && !sameGeneration(m, remote)) return { ...m, base_camera: remote.initial_camera };
        return camera
          ? {
              ...m,
              base_camera: remote.initial_camera,
              initial_camera: keepLocal ? m.initial_camera : remote.initial_camera,
            }
          : { ...m, base_title: remote.title, title: keepLocal ? m.title : remote.title };
      });
      if (!keepLocal) await clearDirty(spaceId, row.kind, row.rev);
      flagConflict(spaceId, kind, false);
    }
  });
  bumpVault();
  await syncAll();
  if ((await dirtyKindsForSpace(spaceId)).has(kind)) throw new Error('本机选择已保存，尚未完成同步');
}

export async function deleteSpace(
  spaceId: string,
  opts: { remote: boolean; purgeOriginal?: boolean },
): Promise<void> {
  if (opts.remote) {
    const client = getClient();
    if (!client || !isOnline()) throw new Error('节点离线，无法删除电脑上的副本');
    await client.deleteSpace(spaceId, opts.purgeOriginal);
    syncStore.set((prev) => ({ remote: prev.remote.filter((r) => r.id !== spaceId) }));
  }
  cancelActiveDownloads(spaceId);
  await withSpaceDownloadLock(spaceId, () =>
    withSpaceLock(spaceId, async () => {
      await deleteSpaceCache(spaceId);
      await clearAllForSpace(spaceId);
      if (!opts.remote && !spaceId.startsWith('local~')) await setCacheManual(spaceId, true);
      flagConflict(spaceId, 'camera', false);
      flagConflict(spaceId, 'meta', false);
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
      if (!m) return 0;
      const client = getClient();
      if (!isOnline() || !client?.owns(spaceId)) throw new Error('无法核实原节点副本，已保留本地模型');
      if ((await dirtySpaceIds()).has(spaceId)) throw new Error('请先同步本地修改');
      const proof = await client.cacheProof(spaceId);
      if (
        proof.snapshot_id !== m.snapshot_id ||
        !proof.model_sha256 ||
        (m.model_sha256 && m.model_sha256 !== proof.model_sha256) ||
        (m.assets.ambient_audio && !proof.audio)
      ) {
        throw new Error('电脑副本不完整或版本不同，已保留本地缓存');
      }
      for (const key of ['splat', 'ambient_audio'] as const) {
        const rel = localAsset(m, key);
        if (!rel) continue;
        const uri = spaceFileUri(spaceId, rel);
        const info = await FileSystem.getInfoAsync(uri);
        if (
          info.exists &&
          !info.isDirectory &&
          (await fileDigest(uri, info.size)) !==
            (key === 'splat' ? (m.mobile_copy?.sha256 ?? proof.model_sha256) : proof.audio)
        )
          throw new Error('本地文件与电脑不同，已保留本地缓存');
      }
      if (client.nodeId !== getClient()?.nodeId) throw new Error('节点已切换');
      await setCacheManual(spaceId, true);
      return deleteLocalSpaceAssets(m);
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
  const [manifests, dirty] = await Promise.all([
    listLocalManifests(),
    dirtySpaceIds().catch(() => new Set<string>()),
  ]);
  const client = getClient();
  const { deferredSplatBytes: deferred, remote } = syncStore.get();
  const remoteById = new Map(remote.map((r) => [r.id, r] as const));

  const localItems = await mapVaultItems(
    manifests,
    async (m): Promise<GalleryItem> => {
      const [cached, coverUri] = await Promise.all([hasLocalSplat(m), localCoverUri(m)]);
      const summary = remoteById.get(m.id);
      const rollback = !!summary && isRollback(m, summary);
      return {
        id: m.id,
        rollback,
        updateAvailable:
          !!summary &&
          (rollback ||
            m.model_version !== summary.model_version ||
            (m.revision ?? 0) < (summary.revision ?? 0) ||
            (!!summary.snapshot_id && m.snapshot_id !== summary.snapshot_id)),
        title: m.title,
        capturedAt: m.captured_at,
        locationName: m.location?.name ?? null,
        pinCount: m.pins.length,
        coverUri,
        cached,
        remoteSplatBytes: deferred[m.id] ?? null,
        dirty: dirty.has(m.id),
        manifest: m,
        remote: remoteById.get(m.id) ?? null,
      };
    },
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
  return items.filter(
    (i) => i.title.toLowerCase().includes(q) || (i.locationName ?? '').toLowerCase().includes(q) ||
      i.capturedAt.slice(0, 10).includes(q),
  );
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
    const known = new Set(jobs.map((j) => j.job_id));
    const waiting = uploadStore
      .get()
      .tasks.filter((t) => t.status === 'completed' && t.jobId && t.nodeId === client.nodeId);
    for (const task of waiting) {
      if (!task.jobId || known.has(task.jobId)) continue;
      try {
        jobs.push(await client.getJob(task.jobId));
      } catch (error) {
        if (isNotFound(error) && task.spaceId) {
          try {
            await releaseTasksForSpace(client, task.spaceId);
            void syncAll();
          } catch {
            await retainTasksForJob(client, task.jobId);
          }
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
      const ownTask = waiting.some((t) => t.jobId === job.job_id);
      const unseen = seededJobs && !seenTerminal.has(job.job_id);
      seenTerminal.add(job.job_id);
      if (seenTerminal.size > 512) seenTerminal.delete(seenTerminal.values().next().value!);
      if (job.status === 'COMPLETED' && (unseen || seenActive.has(job.job_id) || ownTask)) {
        seenActive.delete(job.job_id);
        try {
          await releaseTasksForSpace(client, job.space_id);
        } catch {
          if (ownTask) await retainTasksForJob(client, job.job_id);
        }
        try {
          await downloadSpace(client, client.localId(job.space_id));
          bumpVault();
        } catch {
          // Picked up again on the next pull-to-refresh.
        }
      } else if (job.status !== 'COMPLETED') {
        if (ownTask) await retainTasksForJob(client, job.job_id);
        seenActive.delete(job.job_id);
      }
    }
    seededJobs = true;
    if (Date.now() - lastReconcile > 120000) {
      lastReconcile = Date.now();
      // A desktop retry can finish under another job ID while this phone is offline.
      for (const t of uploadStore.get().tasks) {
        if (t.status !== 'retained' || t.nodeId !== client.nodeId || !t.spaceId || !t.jobId) continue;
        try {
          const remote = await client.getSpace(client.localId(t.spaceId));
          if (remote.publication === 'final' && remote.capture_id === (t.captureId ?? t.jobId) && remote.raw_sha256 === t.sha256)
            await releaseTasksForSpace(client, t.spaceId);
        } catch {
          /* Keep the only known good phone copy. */
        }
      }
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
  const waiting = uploadStore
    .get()
    .tasks.some((t) => t.status === 'completed' && t.nodeId === getClient()?.nodeId);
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
  onUploadArchived(() => {
    if (appActive && isOnline()) void pollJobs().finally(scheduleJobs);
  });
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
    syncStore.set({ remote: [], jobs: [], deferredSplatBytes: {}, conflicts: {}, lastError: null });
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
