/**
 * Phone-local Vault mirror: `FileSystem.documentDirectory + 'vault/{id}/'`.
 *
 * Same layout as the Worker Vault (docs/CONTRACTS.md §1.1):
 *   manifest.json, scene.ply|scene.spz, ambient.m4a, cover.jpg, attachments/
 *
 * Everything the gallery and 3D review need is read from here first, so the app is fully
 * usable in Airplane Mode (AC-06). Manifest writes are atomic: write `manifest.json.tmp`,
 * then rename over `manifest.json` (AC-05).
 */
import * as FileSystem from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Image } from 'react-native';

import { MANIFEST_LIMITS, type Manifest } from '../types/contracts';
import type { CachedSpaceInfo } from '../types/local';
import { randomId } from '../utils/ids';
import { finishDocument, pendingWrite, pendingWriteIds, stageDocument } from './database';

const MAX_PIN_PHOTO_EDGE = 2048;

const ROOT = `${FileSystem.documentDirectory ?? 'file:///'}vault/`;
const MANIFEST = 'manifest.json';
const MANIFEST_TMP = 'manifest.json.tmp';

export function vaultRoot(): string {
  return ROOT;
}

export function spaceDir(spaceId: string): string {
  return `${ROOT}${encodeURIComponent(spaceId)}/`;
}

/** Rejects absolute paths and `..` traversal coming from manifests or the network. */
export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || /^[a-z]+:/i.test(rel)) return false;
  return rel.split('/').every((seg) => seg !== '..' && seg !== '');
}

export function spaceFileUri(spaceId: string, rel: string): string {
  if (!isSafeRelativePath(rel)) throw new Error(`Unsafe vault path: ${rel}`);
  return `${spaceDir(spaceId)}${rel.split('/').map(encodeURIComponent).join('/')}`;
}

export async function ensureDir(uri: string): Promise<void> {
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists) await FileSystem.makeDirectoryAsync(uri, { intermediates: true });
}

export async function fileExists(uri: string): Promise<boolean> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && !info.isDirectory;
}

export async function fileSize(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && !info.isDirectory ? info.size : 0;
}

// ---------------------------------------------------------------------------
// manifest validation
// ---------------------------------------------------------------------------

function isVec3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isManifest(value: unknown): value is Manifest {
  if (!isObj(value)) return false;
  if (value.schema_version !== '1.0' || typeof value.id !== 'string' || typeof value.title !== 'string')
    return false;
  if (typeof value.captured_at !== 'string') return false;
  if (value.location !== null && !isObj(value.location)) return false;
  const assets = value.assets;
  if (!isObj(assets) || typeof assets.splat !== 'string') return false;
  const cam = value.initial_camera;
  if (!isObj(cam) || !isVec3(cam.position) || !isVec3(cam.target) || !isVec3(cam.up)) return false;
  if (typeof cam.fov !== 'number') return false;
  if (!isObj(value.reconstruction)) return false;
  if (!Array.isArray(value.pins) || value.pins.length > MANIFEST_LIMITS.pinsMax) return false;
  if (value.pending_pins !== undefined && !Array.isArray(value.pending_pins)) return false;
  const all = [...value.pins, ...(Array.isArray(value.pending_pins) ? value.pending_pins : [])];
  return (
    new Set(all.map((p) => p?.id)).size === all.length &&
    all.every(
      (p: unknown) =>
        isObj(p) &&
        typeof p.id === 'string' &&
        isVec3(p.position) &&
        typeof p.title === 'string' &&
        typeof p.note === 'string' &&
        Array.isArray(p.photos) &&
        p.photos.length <= MANIFEST_LIMITS.pinPhotosMax &&
        p.photos.every((ph) => typeof ph === 'string'),
    )
  );
}

/** Strips computed API fields (`urls`, `has_raw_video`) so only locked manifest keys are persisted. */
export function toManifest(source: Manifest): Manifest {
  const all = [...source.pins, ...(source.pending_pins ?? [])];
  if (
    source.pins.length > MANIFEST_LIMITS.pinsMax ||
    all.some((p) => p.photos.length > MANIFEST_LIMITS.pinPhotosMax) ||
    new Set(all.map((p) => p.id)).size !== all.length
  ) {
    throw new Error('锚点重复或容量超限，已保留原有记录');
  }
  return {
    schema_version: '1.0',
    id: source.id,
    ...(source.local_capture_id ? { local_capture_id: source.local_capture_id } : {}),
    revision: source.revision,
    snapshot_id: source.snapshot_id,
    pending_pins: source.pending_pins?.length ? source.pending_pins : undefined,
    cached_assets: source.cached_assets,
    mobile_copy: source.mobile_copy,
    model_version: source.model_version,
    coordinate_frame_id: source.coordinate_frame_id,
    publication: source.publication,
    base_pins: source.base_pins,
    base_title: source.base_title,
    base_camera: source.base_camera,
    unplaced_pins: source.unplaced_pins,
    model_sha256: source.model_sha256,
    title: source.title,
    captured_at: source.captured_at,
    location: source.location,
    assets: {
      splat: source.assets.splat,
      ambient_audio: source.assets.ambient_audio ?? null,
      cover: source.assets.cover ?? null,
      raw_video: source.assets.raw_video ?? null,
    },
    reconstruction: { ...source.reconstruction },
    initial_camera: {
      position: [...source.initial_camera.position],
      target: [...source.initial_camera.target],
      up: [...source.initial_camera.up],
      fov: Math.min(MANIFEST_LIMITS.fovMax, Math.max(MANIFEST_LIMITS.fovMin, source.initial_camera.fov)),
    },
    pins: source.pins.map((p) => ({
      id: p.id,
      position: [...p.position],
      title: p.title,
      note: p.note,
      photos: [...p.photos],
      created_at: p.created_at,
    })),
  };
}

// ---------------------------------------------------------------------------
// manifest read / atomic write
// ---------------------------------------------------------------------------

async function readJson(uri: string): Promise<unknown> {
  const text = await FileSystem.readAsStringAsync(uri);
  return JSON.parse(text) as unknown;
}

async function readManifestUnlocked(spaceId: string, allowRecovery: boolean): Promise<Manifest | null> {
  const edit = pendingWrite(spaceId);
  if (edit) {
    const doc: unknown = JSON.parse(edit.document);
    if (!isManifest(doc) || doc.id !== spaceId) throw new Error('待恢复的编辑无法读取，请保留本机数据');
    await writeManifestAtomic(doc);
    await finishDocument(spaceId, edit.rev);
    return doc;
  }
  const dir = spaceDir(spaceId);
  const main = `${dir}${MANIFEST}`;
  const candidates = allowRecovery ? [main, dir + MANIFEST_TMP, main + '.previous'] : [main];
  for (const path of candidates) {
    try {
      if (!(await fileExists(path))) continue;
      const parsed = await readJson(path);
      if (!isManifest(parsed) || parsed.id !== spaceId) continue;
      if (path !== main) await FileSystem.moveAsync({ from: path, to: main }).catch(() => undefined);
      return parsed;
    } catch {
      // A damaged or unreadable copy does not invalidate the next candidate.
    }
  }
  return null;
}

export async function readManifest(spaceId: string): Promise<Manifest | null> {
  return withManifestLock(spaceId, () => readManifestUnlocked(spaceId, true));
}

export async function recoverEdits(): Promise<void> {
  for (const id of pendingWriteIds()) {
    try {
      await readManifest(id);
    } catch {
      /* Retain the journal. Reads of this space retry without blocking other albums. */
    }
  }
}

export function commitDocument(doc: Manifest, change: Parameters<typeof stageDocument>[1]): Promise<Manifest> {
  return withManifestLock(doc.id, async () => {
    const clean = toManifest(doc);
    await stageDocument(clean, change);
    const written = await readManifestUnlocked(doc.id, true);
    if (!written) throw new Error('编辑已写入恢复日志，请重新打开空间');
    return written;
  });
}

export async function writeManifestAtomic(manifest: Manifest): Promise<void> {
  const dir = spaceDir(manifest.id);
  await ensureDir(dir);
  const main = `${dir}${MANIFEST}`;
  const tmp = `${dir}${MANIFEST_TMP}`;
  const clean = toManifest(manifest);
  await FileSystem.writeAsStringAsync(tmp, JSON.stringify(clean, null, 2));
  try {
    // Android File.renameTo -> rename(2): atomically replaces the destination.
    await FileSystem.moveAsync({ from: tmp, to: main });
  } catch {
    // Keep the previous document if a platform refuses overwrite or storage is full.
    const backup = main + '.previous';
    if (await fileExists(main)) await FileSystem.moveAsync({ from: main, to: backup });
    try {
      await FileSystem.moveAsync({ from: tmp, to: main });
    } catch (error) {
      if (!(await fileExists(main)) && (await fileExists(backup)))
        await FileSystem.moveAsync({ from: backup, to: main });
      throw error;
    }
    await FileSystem.deleteAsync(backup, { idempotent: true }).catch(() => undefined);
  }
}

/**
 * Per-space Promise mutex: read-modify-write cycles on one manifest never interleave (a pin save
 * racing a sync push used to drop one side's edit). Different spaces still run in parallel.
 */
const manifestLocks = new Map<string, Promise<unknown>>();

function withManifestLock<R>(spaceId: string, fn: () => Promise<R>): Promise<R> {
  const prev = manifestLocks.get(spaceId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  manifestLocks.set(spaceId, tail);
  void tail.then(() => {
    if (manifestLocks.get(spaceId) === tail) manifestLocks.delete(spaceId);
  });
  return run;
}

export function updateManifest(spaceId: string, mutate: (current: Manifest) => Manifest): Promise<Manifest> {
  return withManifestLock(spaceId, async () => {
    const current = await readManifestUnlocked(spaceId, true);
    if (!current) throw new Error(`本地空间 ${spaceId} 不存在`);
    const next = mutate(current);
    await writeManifestAtomic(next);
    return next;
  });
}

/** Writes `manifest` only when its persisted JSON differs from what is on disk (skips pull no-op churn). */
export function writeManifestIfChanged(manifest: Manifest): Promise<boolean> {
  return withManifestLock(manifest.id, async () => {
    const current = await readManifestUnlocked(manifest.id, true);
    if (current && JSON.stringify(toManifest(current)) === JSON.stringify(toManifest(manifest))) return false;
    await writeManifestAtomic(manifest);
    return true;
  });
}

export async function listLocalSpaceIds(): Promise<string[]> {
  await ensureDir(ROOT);
  const entries = await FileSystem.readDirectoryAsync(ROOT);
  return entries
    .filter((name) => !name.startsWith('.') && !name.startsWith('_'))
    .map((name) => {
      try {
        return decodeURIComponent(name);
      } catch {
        return name;
      }
    });
}

/** Limit concurrent native bridge calls even when thousands of cards are mirrored. */
export async function mapVaultItems<T, R>(items: T[], read: (value: T) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(items.length, 8) }, async () => {
      while (next < items.length) {
        const index = next++;
        result[index] = await read(items[index]);
      }
    }),
  );
  return result;
}

export async function listLocalManifests(): Promise<Manifest[]> {
  const ids = await listLocalSpaceIds();
  const manifests = await mapVaultItems(ids, (id) => readManifest(id).catch(() => null));
  return manifests
    .filter((m): m is Manifest => m !== null)
    .sort((a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at));
}

// ---------------------------------------------------------------------------
// assets
// ---------------------------------------------------------------------------

export function localAsset(manifest: Manifest, key: 'splat'): string;
export function localAsset(manifest: Manifest, key: 'cover' | 'ambient_audio' | 'splat'): string | null;
export function localAsset(manifest: Manifest, key: 'cover' | 'ambient_audio' | 'splat'): string | null {
  return manifest.cached_assets?.[key] ?? manifest.assets[key];
}

export async function localCoverUri(manifest: Manifest): Promise<string | null> {
  if (!manifest.assets.cover || !isSafeRelativePath(manifest.assets.cover)) return null;
  const uri = spaceFileUri(manifest.id, localAsset(manifest, 'cover')!);
  if (!(await fileExists(uri))) return null;
  const ver = manifest.reconstruction?.created_at;
  return ver ? `${uri}?v=${encodeURIComponent(ver)}` : uri;
}

export async function hasLocalSplat(manifest: Manifest): Promise<boolean> {
  if (!isSafeRelativePath(manifest.assets.splat)) return false;
  return (await fileSize(spaceFileUri(manifest.id, localAsset(manifest, 'splat')))) > 0;
}

export async function localAudioUri(manifest: Manifest): Promise<string | null> {
  const rel = localAsset(manifest, 'ambient_audio');
  if (!rel || !isSafeRelativePath(rel)) return null;
  const uri = spaceFileUri(manifest.id, rel);
  return (await fileExists(uri)) ? uri : null;
}

function probeImageSize(uri: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      () => resolve(null),
    );
  });
}

/**
 * Compresses & downscales a picked photo (max 2048px long edge, JPEG q=0.85) into
 * `vault/{id}/attachments/` and returns its manifest-relative path. Falls back to raw copy
 * if manipulation is unavailable for the input format.
 */
export async function importAttachment(spaceId: string, sourceUri: string): Promise<string> {
  await ensureDir(`${spaceDir(spaceId)}attachments/`);
  try {
    const dims = await probeImageSize(sourceUri);
    const ctx = ImageManipulator.manipulate(sourceUri);
    let rendered: Awaited<ReturnType<typeof ctx.renderAsync>> | null = null;
    try {
      if (dims && Math.max(dims.width, dims.height) > MAX_PIN_PHOTO_EDGE) {
        ctx.resize(dims.width >= dims.height ? { width: MAX_PIN_PHOTO_EDGE } : { height: MAX_PIN_PHOTO_EDGE });
      }
      rendered = await ctx.renderAsync();
      const saved = await rendered.saveAsync({ compress: 0.85, format: SaveFormat.JPEG });
      const rel = `attachments/${randomId('att')}.jpg`;
      const dest = spaceFileUri(spaceId, rel);
      try {
        await FileSystem.moveAsync({ from: saved.uri, to: dest });
      } catch {
        await FileSystem.copyAsync({ from: saved.uri, to: dest });
        await FileSystem.deleteAsync(saved.uri, { idempotent: true }).catch(() => undefined);
      }
      return rel;
    } finally {
      rendered?.release();
      ctx.release();
    }
  } catch {
    const extMatch = /\.(jpe?g|png|webp)(?:\?|$)/i.exec(sourceUri);
    const ext = extMatch ? extMatch[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
    const rel = `attachments/${randomId('att')}.${ext}`;
    await FileSystem.copyAsync({ from: sourceUri, to: spaceFileUri(spaceId, rel) });
    return rel;
  }
}

export async function deleteAttachmentFile(spaceId: string, rel: string): Promise<void> {
  if (!isSafeRelativePath(rel)) return;
  await FileSystem.deleteAsync(spaceFileUri(spaceId, rel), { idempotent: true });
}

export async function renameAttachment(spaceId: string, fromRel: string, toRel: string): Promise<void> {
  if (fromRel === toRel) return;
  const from = spaceFileUri(spaceId, fromRel);
  const to = spaceFileUri(spaceId, toRel);
  await ensureDir(`${spaceDir(spaceId)}attachments/`);
  // Keep the referenced file through the manifest commit. Pruning removes the old name later.
  if (!(await fileExists(to))) await FileSystem.copyAsync({ from, to });
}

/** Files younger than this are never pruned (they may belong to a pin save that is in flight). */
const PRUNE_GRACE_SEC = 120;

/**
 * Deletes files in `vault/{id}/attachments/` that no pin references any more and that are not
 * waiting for upload (`keep`, from pending_attachments). Returns the number of files removed.
 */
export async function pruneAttachments(manifest: Manifest, keep: ReadonlySet<string>): Promise<number> {
  const dir = `${spaceDir(manifest.id)}attachments/`;
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists || !info.isDirectory) return 0;
  const referenced = new Set<string>();
  for (const pin of [...manifest.pins, ...(manifest.pending_pins ?? [])])
    for (const ph of pin.photos) referenced.add(ph);
  const nowSec = Date.now() / 1000;
  let removed = 0;
  for (const name of await FileSystem.readDirectoryAsync(dir)) {
    if (name.endsWith('.part') || name.startsWith('.')) continue;
    const rel = `attachments/${name}`;
    if (referenced.has(rel) || keep.has(rel)) continue;
    const uri = `${dir}${encodeURIComponent(name)}`;
    const st = await FileSystem.getInfoAsync(uri);
    if (!st.exists || st.isDirectory) continue;
    if (typeof st.modificationTime === 'number' && nowSec - st.modificationTime < PRUNE_GRACE_SEC) continue;
    await FileSystem.deleteAsync(uri, { idempotent: true });
    removed += 1;
  }
  return removed;
}

// ---------------------------------------------------------------------------
// cache accounting
// ---------------------------------------------------------------------------

async function dirSize(uri: string): Promise<number> {
  // listCachedSpaces already walks multiple spaces concurrently. Keep a single
  // native call in flight per walk, even for albums with hundreds of photos.
  const stack = [uri];
  let total = 0;
  while (stack.length) {
    const current = stack.pop()!;
    const info = await FileSystem.getInfoAsync(current);
    if (!info.exists) continue;
    if (!info.isDirectory) {
      total += info.size;
      continue;
    }
    const prefix = current.replace(/\/?$/, '/');
    for (const name of await FileSystem.readDirectoryAsync(current)) {
      stack.push(prefix + encodeURIComponent(name));
    }
  }
  return total;
}

export async function listCachedSpaces(): Promise<CachedSpaceInfo[]> {
  const manifests = await listLocalManifests();
  return mapVaultItems(manifests, async (m) => {
    const [sizeBytes, hasSplat] = await Promise.all([dirSize(spaceDir(m.id)), hasLocalSplat(m)]);
    return { id: m.id, title: m.title, sizeBytes, hasSplat };
  });
}

/** Walks the whole vault folder. Prefer summing `listCachedSpaces()` when that list is loaded anyway. */
export async function totalCacheBytes(): Promise<number> {
  return dirSize(ROOT);
}

/** Removes the whole `vault/{id}/` folder (manifest, splat, cover, audio, attachments). */
export async function deleteSpaceCache(spaceId: string): Promise<void> {
  await FileSystem.deleteAsync(spaceDir(spaceId), { idempotent: true });
}

/**
 * Removes downloaded heavy assets (splat + ambient audio) but keeps manifest.json, cover.jpg and
 * attachments, so the gallery card stays visual and the space can be re-downloaded later.
 * Returns the number of bytes freed.
 */
export async function deleteSpaceAssets(manifest: Manifest): Promise<number> {
  const rels = [localAsset(manifest, 'splat'), localAsset(manifest, 'ambient_audio')];
  const sizes = await Promise.all(
    rels
      .filter((r): r is string => typeof r === 'string' && isSafeRelativePath(r))
      .map(async (r) => {
        const uri = spaceFileUri(manifest.id, r);
        const size = await fileSize(uri);
        await FileSystem.deleteAsync(uri, { idempotent: true });
        return size;
      }),
  );
  return sizes.reduce((a, b) => a + b, 0);
}
