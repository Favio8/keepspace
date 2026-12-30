/**
 * KeepSpace phone backup v1. Only catalog data crosses the Expo bridge.
 * Android streams media and owns the durable, replayable publication step.
 * See docs/PHONE_BACKUP.zh-CN.md for the byte format.
 */
import { requireOptionalNativeModule } from 'expo';
import * as FS from 'expo-file-system';
import { Platform } from 'react-native';

import { createStore } from '../state/store';
import { insertUploadTask, listUploadTasks, pendingWriteIds } from '../storage/database';
import { isManifest, listLocalSpaceIds, readManifest } from '../storage/localVault';
import {
  MANIFEST_LIMITS as limits, UPLOAD_LIMITS, type Manifest, type MemoryPin, type SpaceLocation,
} from '../types/contracts';
import type { UploadTask } from '../types/local';
import { uuid } from '../utils/ids';
import { withSpaceLock } from '../utils/spaceLock';
import { bumpVault } from './syncService';
import { uploadStore } from './uploadQueue';

type Progress = { phase: 'write' | 'verify' | 'read'; done: number; total: number };
type Verified = { catalog: string; sizes: number[]; hashes: string[] };
interface BackupNative {
  sizes(paths: string[]): Promise<number[]>;
  exportBackup(catalog: string, paths: string[], sizes: number[], hashes: string[]): Promise<true | null>;
  importBackup(): Promise<Verified | null>;
  prepareRestore(targets: string[], ids: string[], documents: string[], receipt: string): Promise<void>;
  recoverRestore(): Promise<string | null>;
  finishRestore(): Promise<void>;
  discardRestore(): Promise<boolean>;
  cancelBackup(): void;
  addListener(name: 'onBackupProgress', listener: (event: Progress) => void): { remove(): void };
}

const native = Platform.OS === 'android' && FS.documentDirectory
  ? requireOptionalNativeModule<BackupNative>('KeepSpaceBackup') : null;
export const phoneBackupAvailable = !!native;

type Capture = Pick<UploadTask,
  'id' | 'title' | 'capturedAt' | 'durationSec' | 'location' | 'extractAudio' | 'preset' | 'engine'
> & { ext: 'mp4' | 'mov'; includeEmbeddedLocation: boolean };
type RestoredTake = Capture & { size: number; sha256: string };
type Omitted = { skippedSpaces: number; skippedTakes: number; missingLinks: number };
type Catalog = Omitted & {
  createdAt: string;
  spaces: Manifest[];
  captures: Capture[];
  files: string[];
};
export type BackupSummary = Omitted & {
  spaces: number; models: number; takes: number; pins: number; drafts: number;
  photos: number; missingPhotos: number; missingCovers: number; missingAudio: number; bytes: number;
};
type Receipt = { summary: BackupSummary; takes: RestoredTake[] };
type Operation = 'export' | 'restore' | 'recover';
type BackupState = {
  operation: Operation | null;
  phase: Progress['phase'] | 'scan' | 'choose' | 'save' | 'cancel' | null;
  done: number;
  total: number;
  result: BackupSummary | null;
  message: string;
  error: boolean;
  retryRecovery: boolean;
};

const initial: BackupState = {
  operation: null, phase: null, done: 0, total: 0, result: null, message: '', error: false, retryRecovery: false,
};
export const phoneBackupStore = createStore<BackupState>(initial);

const MAX_FILES = 16_384;
const MAX_JSON = 8 * 1024 * 1024;
const MAX_FILE = 16 * 1024 ** 3;
const MAX_TOTAL = 128 * 1024 ** 3;
const LIMIT = '备份超过文件数量或容量限制';
const INVALID = '备份清单无效，未导入任何文件';
const BAD_PATH = '文件路径不符合 KeepSpace 的存储规则';
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const IMAGE = /\.(jpe?g|png|webp)$/i;
const MODEL = /\.(ply|spz|splat)$/i;
const AUDIO = /\.(m4a|mp3|wav|aac|ogg|opus)$/i;
const ASSET = /^(?:offline\/[a-zA-Z0-9_.-]{1,128}\/)?(?:versions\/[a-zA-Z0-9_.-]{1,128}\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,191}\.[a-zA-Z0-9]+$/;
const PHOTO = /^attachments\/[^./\\:*?"<>|%#\x00-\x1f\x7f-\x9f][^/\\:*?"<>|%#\x00-\x1f\x7f-\x9f]{0,243}\.(?:jpe?g|png|webp)$/i;
const SPACE = /^[a-zA-Z0-9][a-zA-Z0-9_.~-]{0,219}$/;

class BackupError extends Error {}
function check(condition: unknown, message = INVALID): asserts condition {
  if (!condition) throw new BackupError(message);
}
function count(n: number, max = MAX_FILES): number {
  check(Number.isSafeInteger(n) && n >= 0 && n <= max);
  return n;
}
function finite(n: number, low: number, high = Number.MAX_SAFE_INTEGER): number {
  check(Number.isFinite(n) && n >= low && n <= high);
  return n;
}
function text(s: string, max: number): string {
  check(typeof s === 'string' && s.length <= 2 * max && Array.from(s).length <= max);
  return s;
}

// Kotlin writes lengths in UTF-8 bytes. Limit before displaying the picker,
// including CJK and emoji, without allocating another copy of a large catalog.
function fitsMetadataLimit(json: string): boolean {
  if (json.length > MAX_JSON) return false;
  if (json.length * 3 <= MAX_JSON) return true;
  let size = 0;
  for (const c of json) {
    const v = c.codePointAt(0)!;
    size += v < 128 ? 1 : v < 2048 ? 2 : v < 65536 ? 3 : 4;
    if (size > MAX_JSON) return false;
  }
  return true;
}

function timestamp(s: string): string {
  check(/^\d{4}-\d\d-\d\d/.test(text(s, 64)) && Number.isFinite(Date.parse(s)));
  return s;
}
function location(value: SpaceLocation | null): SpaceLocation | null {
  if (value == null) return null;
  check(typeof value === 'object' && !Array.isArray(value));
  return {
    name: value.name == null ? null : text(value.name, limits.locationNameMax),
    lat: value.lat == null ? null : finite(value.lat, -90, 90),
    lng: value.lng == null ? null : finite(value.lng, -180, 180),
  };
}

function capture(source: Capture | (UploadTask & {includeEmbeddedLocation?: boolean}), id: string, ext: string): Capture {
  check(ext === 'mp4' || ext === 'mov');
  check(['fast', 'balanced', 'high'].includes(source.preset) && typeof source.extractAudio === 'boolean');
  check(source.engine === null || ['mock', 'brush', 'gsplat'].includes(source.engine));
  return {
    id, ext, title: text(source.title, 512), capturedAt: timestamp(source.capturedAt),
    durationSec: finite(source.durationSec, 0), location: location(source.location),
    extractAudio: source.extractAudio, preset: source.preset, engine: source.engine,
    includeEmbeddedLocation: source.includeEmbeddedLocation === true,
  };
}

type AssetVisitor = (key: string, source: string, hash: string) => void;

/**
 * Rebuild every nested object. In particular, base_* and snapshot data, URLs,
 * node-scoped space IDs and upload receipts must never reach the document.
 * Shared photos retain one payload even when a draft and a pin both use it.
 */
function projectSpace(
  source: Manifest, id: string, take: string | undefined, visit: AssetVisitor,
): Manifest {
  check(isManifest(source));
  const photos = new Map<string, string>();
  const unplaced: Record<string, string> = Object.create(null);
  const frames = new Map<string, string>([[source.coordinate_frame_id ?? 'legacy', 'frame_0']]);
  const pin = (p: MemoryPin): MemoryPin => {
    check(p.id.length > 0 && !['__proto__', 'constructor', 'prototype'].includes(p.id));
    if (source.unplaced_pins && Object.prototype.hasOwnProperty.call(source.unplaced_pins, p.id)) {
      const frame = text(source.unplaced_pins[p.id], 256);
      if (!frames.has(frame)) frames.set(frame, 'frame_' + frames.size);
      unplaced[p.id] = frames.get(frame)!;
    }
    return {
      id: text(p.id, 64), position: [...p.position], created_at: timestamp(p.created_at),
      title: text(p.title, limits.pinTitleMax), note: text(p.note, limits.pinNoteMax),
      photos: p.photos.map((path) => {
        check(PHOTO.test(path) && !path.includes('..'), BAD_PATH);
        const found = photos.get(path);
        if (found) return found;
        const key = 'attachments/p' + photos.size + IMAGE.exec(path)![0].toLowerCase();
        photos.set(path, key);
        visit(key, path, '');
        return key;
      }),
    };
  };
  const modelHash = source.mobile_copy?.sha256 ?? source.model_sha256 ?? null;
  check(modelHash === null || (typeof modelHash === 'string' && SHA.test(modelHash)));
  const asset = (key: 'splat' | 'cover' | 'ambient_audio', name: string, ext: RegExp) => {
    const path = source.cached_assets?.[key] ?? source.assets[key];
    if (path == null) return null;
    check(typeof path === 'string' && !path.includes('..') && ASSET.test(path) && ext.test(path), BAD_PATH);
    const dest = name + ext.exec(path)![0].toLowerCase();
    visit(dest, path, key === 'splat' ? modelHash ?? '' : '');
    return dest;
  };
  const splat = asset('splat', 'scene', MODEL);
  check(splat);
  const camera = source.initial_camera;
  const r = source.reconstruction;
  check(['device', 'mock', 'brush', 'gsplat'].includes(r.engine));
  check(['fast', 'balanced', 'high', 'custom'].includes(r.preset));
  return {
    id, schema_version: '1.0', revision: 0, local_capture_id: take,
    title: text(source.title, limits.titleMax), captured_at: timestamp(source.captured_at),
    location: location(source.location), model_sha256: modelHash, coordinate_frame_id: 'frame_0',
    publication: source.publication === 'preview' ? 'preview' : 'final',
    assets: {
      splat, cover: asset('cover', 'cover', IMAGE), ambient_audio: asset('ambient_audio', 'ambient', AUDIO),
      raw_video: null,
    },
    initial_camera: {
      position: [...camera.position], target: [...camera.target], up: [...camera.up],
      fov: finite(camera.fov, limits.fovMin, limits.fovMax),
    },
    reconstruction: {
      engine: r.engine, preset: r.preset, frames_used: count(r.frames_used, 1e9),
      splat_count: count(source.mobile_copy?.count ?? r.splat_count, 1e9),
      psnr: r.psnr == null ? null : finite(r.psnr, -1e6), duration_sec: finite(r.duration_sec, 0),
      created_at: timestamp(r.created_at), partial: r.partial === true,
      registration_ratio: r.registration_ratio == null ? null : finite(r.registration_ratio, 0, 1),
    },
    pins: source.pins.map(pin), pending_pins: source.pending_pins?.map(pin), unplaced_pins: unplaced,
  };
}

function takePath(take: Capture): string {
  return 'captures/' + take.id + '.' + take.ext;
}
function captureSource(task: UploadTask): string | null {
  if (FS.documentDirectory && task.fileUri.startsWith(FS.documentDirectory)) {
    const path = task.fileUri.slice(FS.documentDirectory.length);
    if (/^captures\/[a-zA-Z0-9_-]{1,96}\.(mp4|mov)$/i.test(path)) return path;
  }
  // Expo Camera's documented hand-off may remain here after a failed move.
  if (task.status === 'retained' && FS.cacheDirectory && task.fileUri.startsWith(FS.cacheDirectory)) {
    const path = task.fileUri.slice(FS.cacheDirectory.length);
    const name = /^(?:Camera|ImagePicker)\/([a-f0-9-]{36})\.mp4$/.exec(path);
    if (name && UUID.test(name[1])) return path;
  }
  return null;
}

function summarize(catalog: Catalog, sizes: number[]): BackupSummary {
  const present = new Set(catalog.files);
  const summary: BackupSummary = {
    spaces: catalog.spaces.length, models: 0, takes: catalog.captures.length,
    pins: 0, drafts: 0, photos: 0, missingPhotos: 0, missingCovers: 0, missingAudio: 0,
    skippedSpaces: count(catalog.skippedSpaces), skippedTakes: count(catalog.skippedTakes),
    missingLinks: count(catalog.missingLinks), bytes: sizes.reduce((sum, size) => sum + size, 0),
  };
  check(summary.bytes <= MAX_TOTAL, LIMIT);
  for (const m of catalog.spaces) {
    const has = (key: string) => present.has('vault/' + m.id + '/' + key);
    if (has(m.assets.splat)) summary.models++;
    if (m.assets.cover && !has(m.assets.cover)) summary.missingCovers++;
    if (m.assets.ambient_audio && !has(m.assets.ambient_audio)) summary.missingAudio++;
    summary.pins += m.pins.length;
    summary.drafts += m.pending_pins?.length ?? 0;
    const photos = new Set([...m.pins, ...(m.pending_pins ?? [])].flatMap(p => p.photos));
    for (const path of photos) {
      if (has(path)) summary.photos++;
      else summary.missingPhotos++;
    }
  }
  return summary;
}

let cancelled = false;
function checkCancelled(): void {
  if (cancelled) throw new BackupError('已取消');
}

async function inventory(bridge: BackupNative): Promise<{
  catalog: string; paths: string[]; sizes: number[]; hashes: string[]; summary: BackupSummary;
}> {
  const catalog: Catalog = {
    createdAt: new Date().toISOString(), spaces: [], captures: [], files: [],
    skippedSpaces: 0, skippedTakes: 0, missingLinks: 0,
  };
  const paths: string[] = [], sizes: number[] = [], hashes: string[] = [];
  let metadata = 0;
  function append(key: string, path: string, size: number, hash: string) {
    check(paths.length < MAX_FILES && Number.isSafeInteger(size) && size > 0 && size <= MAX_FILE, LIMIT);
    check(!hash || SHA.test(hash), '本机文件摘要无效，请先检查原片和模型');
    metadata += key.length;
    check(metadata <= MAX_JSON, LIMIT);
    catalog.files.push(key);
    paths.push(path);
    sizes.push(size);
    hashes.push(hash);
  }

  const takeIds = new Map<string, string>();
  // A confirmed server job can be linked even before the phone learned to
  // persist local_capture_id. Do not infer ownership from a title, an unscoped
  // legacy ID, or two competing originals for the same space.
  const confirmed = new Map<string, string | null>();
  const tasks = (await listUploadTasks()).filter(t => t.status !== 'cancelled');
  check(tasks.length <= MAX_FILES, LIMIT);
  const eligible: { task: UploadTask; path: string }[] = [];
  for (const task of tasks) {
    if (task.status === 'archived' && task.captureId && task.sha256 && task.spaceId &&
        task.nodeId && /^[a-f0-9]{32}$/.test(task.nodeId) && !task.spaceId.includes('~')) {
      const key = task.nodeId + '~' + task.spaceId;
      confirmed.set(key, confirmed.has(key) ? null : task.id);
    }
    const path = captureSource(task);
    if (path) eligible.push({ task, path });
    else catalog.skippedTakes++;
  }
  const takeSizes = eligible.length ? await bridge.sizes(eligible.map(entry => entry.path)) : [];
  for (const [i, { task, path }] of eligible.entries()) {
    checkCancelled();
    const size = takeSizes[i];
    if (size === 0) { catalog.skippedTakes++; continue; }
    check(size === task.totalSize, '原片大小与本机记录不符，请先检查原文件');
    const ext = path.startsWith('ImagePicker/') && /\.mov$/i.test(task.filename)
      ? 'mov' : path.slice(-3).toLowerCase();
    const saved = capture(task, 'c' + catalog.captures.length, ext);
    metadata += JSON.stringify(saved).length;
    append(takePath(saved), path, size, task.sha256 ?? '');
    takeIds.set(task.id, saved.id);
    catalog.captures.push(saved);
  }

  const ids = [...new Set([...(await listLocalSpaceIds()), ...pendingWriteIds()])];
  check(ids.length <= MAX_FILES, LIMIT);
  for (const id of ids) {
    checkCancelled();
    if (!SPACE.test(id) || id.includes('..')) { catalog.skippedSpaces++; continue; }
    await withSpaceLock(id, async () => {
      const prefix = 'vault/' + id + '/';
      // Validate the directory and all recovery candidates before the vault
      // reader resolves a pending edit or reads manifest.json.previous.
      await bridge.sizes([prefix + 'manifest.json']);
      const local = await readManifest(id);
      if (!local) { catalog.skippedSpaces++; return; }
      const alias = 's' + catalog.spaces.length;
      const original = local.local_capture_id ?? confirmed.get(id);
      const linked = original ? takeIds.get(original) : undefined;
      if ((original || confirmed.has(id)) && !linked) catalog.missingLinks++;
      const refs: { key: string; path: string; hash: string }[] = [];
      const saved = projectSpace(local, alias, linked, (name, path, hash) => {
        check(refs.length < MAX_FILES, LIMIT);
        refs.push({ key: 'vault/' + alias + '/' + name, path: prefix + path, hash });
      });
      metadata += JSON.stringify(saved).length;
      check(metadata <= MAX_JSON, LIMIT);
      const stat = await bridge.sizes(refs.map(ref => ref.path));
      refs.forEach(({ key, path, hash }, i) => {
        if (stat[i] !== 0) append(key, path, stat[i], hash);
      });
      catalog.spaces.push(saved);
    });
  }
  check(catalog.spaces.length || catalog.captures.length,
    catalog.skippedTakes || catalog.skippedSpaces
      ? '没有可读的本机资料，请检查原片是否已保存、空间是否已下载' : '本机还没有可备份的原片或空间');
  const json = JSON.stringify(catalog);
  check(fitsMetadataLimit(json), LIMIT);
  return { catalog: json, paths, sizes, hashes, summary: summarize(catalog, sizes) };
}

/** Treat even a checksum-valid catalog as untrusted. None of its path strings
 * is ever a destination. Reconstruct the complete allowlist from typed fields. */
function restorePlan(data: Verified, existing: UploadTask[]) {
  check(data.catalog.length <= MAX_JSON && data.sizes.length <= MAX_FILES, LIMIT);
  const catalog: Catalog = JSON.parse(data.catalog);
  check(catalog && Array.isArray(catalog.files) && Array.isArray(catalog.captures) && Array.isArray(catalog.spaces));
  timestamp(catalog.createdAt);
  check(catalog.files.length === data.sizes.length && data.hashes.length === data.sizes.length);
  check(catalog.captures.length <= MAX_FILES && catalog.spaces.length <= MAX_FILES, LIMIT);
  check(catalog.spaces.length || catalog.captures.length);
  const positions = new Map<string, number>();
  catalog.files.forEach((key, i) => {
    check(typeof key === 'string' && key.length < 100 && !positions.has(key), BAD_PATH);
    check(count(data.sizes[i], MAX_FILE) > 0 && SHA.test(data.hashes[i]));
    positions.set(key, i);
  });
  const targets: string[] = [];
  const takeIds = new Map<string, string>();
  const usedIds = new Set(existing.map(t => t.id));
  function fresh(): string {
    const id = uuid();
    check(UUID.test(id) && !usedIds.has(id), '无法分配新的本地编号，请重试');
    usedIds.add(id);
    return id;
  }
  const takes: RestoredTake[] = catalog.captures.map((item, i) => {
    check(item.id === 'c' + i);
    const saved = capture(item, fresh(), item.ext);
    const key = takePath(item);
    const index = positions.get(key);
    check(index !== undefined);
    takeIds.set(item.id, saved.id);
    targets[index] = takePath(saved);
    positions.delete(key);
    return { ...saved, size: data.sizes[index], sha256: data.hashes[index] };
  });
  const spaces = catalog.spaces.map((m, i) => {
    check(m.id === 's' + i && m.cached_assets === undefined && m.mobile_copy === undefined);
    check(!m.local_capture_id || takeIds.has(m.local_capture_id));
    const id = 'local~' + fresh().replace(/-/g, '');
    let modelHash: string | undefined;
    const saved = projectSpace(m, id, m.local_capture_id ? takeIds.get(m.local_capture_id) : undefined,
      (key, source, expected) => {
        check(source === key, BAD_PATH);
        const logicalPath = 'vault/' + m.id + '/' + key;
        const index = positions.get(logicalPath);
        if (index === undefined) return; // An uncached reference, counted in the summary below.
        check(!expected || data.hashes[index] === expected, '模型摘要与空间清单不一致，未恢复');
        if (key === m.assets.splat) modelHash = data.hashes[index];
        targets[index] = 'vault/' + id + '/' + key;
        positions.delete(logicalPath);
      });
    if (modelHash) saved.model_sha256 = modelHash;
    return saved;
  });
  check(!positions.size, BAD_PATH);
  const summary = summarize(catalog, data.sizes);
  const receipt: Receipt = { takes, summary };
  return {
    targets, ids: spaces.map(space => space.id), documents: spaces.map(space => JSON.stringify(space)),
    receipt: JSON.stringify(receipt),
  };
}

function localTask(take: RestoredTake): UploadTask {
  check(FS.documentDirectory && UUID.test(take.id) && SHA.test(take.sha256) && count(take.size, MAX_FILE) > 0);
  const { ext, ...saved } = capture(take, take.id, take.ext);
  const now = new Date().toISOString();
  const chunkSize = UPLOAD_LIMITS.defaultChunkSize;
  return {
    ...saved, status: 'local', nodeId: null, uploadId: null, jobId: null, spaceId: null, captureId: null,
    fileUri: FS.documentDirectory + takePath(take), filename: 'capture.' + ext,
    totalSize: take.size, chunkSize, totalChunks: Math.ceil(take.size / chunkSize), receivedChunks: [],
    sha256: take.sha256, hashedBytes: take.size, sha256State: null, sha256Chunks: 0,
    error: null, createdAt: now, updatedAt: now,
  };
}

async function publish(bridge: BackupNative): Promise<BackupSummary | null> {
  const raw = await bridge.recoverRestore();
  if (raw === null) return null;
  const receipt: Receipt = JSON.parse(raw);
  check(Array.isArray(receipt.takes) && receipt.takes.length === count(receipt.summary.takes));
  const rows = receipt.takes.map(localTask);
  const sizes = rows.length ? await bridge.sizes(receipt.takes.map(takePath)) : [];
  const known = new Map((await listUploadTasks()).map(t => [t.id, t]));
  const added: UploadTask[] = [];
  for (const [i, task] of rows.entries()) {
    check(sizes[i] === task.totalSize, '恢复的原片不完整，已保留恢复记录');
    const present = known.get(task.id);
    // A process kill may have interrupted this loop. Never reinsert a completed
    // row, replace a conflicting row, or reset edits made since publication.
    if (present) check(present.fileUri === task.fileUri && present.totalSize === task.totalSize);
    else await insertUploadTask(task);
    added.push(present ?? task);
  }
  await bridge.finishRestore();
  uploadStore.set(prev => {
    const ids = new Set(prev.tasks.map(task => task.id));
    return { tasks: [...prev.tasks, ...added.filter(task => !ids.has(task.id))] };
  });
  bumpVault();
  return receipt.summary;
}

function explain(error: unknown, operation: Operation): string {
  if (error instanceof BackupError) {
    return operation === 'export' && error.message === INVALID
      ? '本机记录不完整，请检查空间清单和原片信息' : error.message;
  }
  const nativeError = error as { code?: string; message?: string } | null;
  if (nativeError?.code?.startsWith('ERR_BACKUP_') && nativeError.message) return nativeError.message;
  return operation === 'export'
    ? '无法整理本机资料，请检查存储空间后重试'
    : '无法读取备份清单，请检查文件是否完整';
}

async function run(operation: Operation): Promise<void> {
  if (!native || phoneBackupStore.get().operation) return;
  if (phoneBackupStore.get().retryRecovery) operation = 'recover';
  cancelled = false;
  let staged = false;
  let committing = operation === 'recover';
  let listener: { remove(): void } | undefined;
  phoneBackupStore.set({ ...initial, operation, phase: operation === 'export' ? 'scan' : operation === 'restore' ? 'choose' : 'save' });
  try {
    listener = native.addListener('onBackupProgress', event => {
      if (!cancelled && !committing) phoneBackupStore.set({ phase: event.phase, done: event.done, total: event.total });
    });
    if (operation === 'export') {
      const plan = await inventory(native);
      checkCancelled();
      phoneBackupStore.set({ phase: 'choose' });
      const saved = await native.exportBackup(plan.catalog, plan.paths, plan.sizes, plan.hashes);
      phoneBackupStore.set(saved
        ? { message: '备份已保存，回读校验通过', result: plan.summary }
        : { message: '已取消备份' });
      return;
    }
    if (operation === 'restore') {
      const verified = await native.importBackup();
      if (!verified) { phoneBackupStore.set({ message: '已取消恢复' }); return; }
      staged = true;
      checkCancelled();
      const plan = restorePlan(verified, await listUploadTasks());
      checkCancelled();
      phoneBackupStore.set({ phase: 'save' });
      await native.prepareRestore(plan.targets, plan.ids, plan.documents, plan.receipt);
      committing = true;
    }
    const result = await publish(native);
    check(result || operation === 'recover');
    if (result) {
      phoneBackupStore.set({ result, message: operation === 'recover' ? '上次中断的恢复已完成' : '已恢复为本机副本' });
    }
  } catch (error) {
    if (staged && !committing) {
      // A failure immediately after persisting the receipt is also replayable.
      committing = !await native.discardRestore().catch(() => false);
    }
    const stopped = cancelled || (error as { code?: string })?.code === 'ERR_BACKUP_CANCELLED';
    const partial = (error as { code?: string })?.code === 'ERR_BACKUP_PARTIAL';
    if (committing) {
      phoneBackupStore.set({
        message: '恢复尚未完成，原有资料已保留。请检查可用空间后继续恢复。', error: true, retryRecovery: true,
      });
    } else if (stopped && !partial) {
      phoneBackupStore.set({ message: operation === 'export' ? '已取消备份' : '已取消恢复' });
    } else {
      phoneBackupStore.set({ error: true, message: explain(error, operation) });
    }
  } finally {
    listener?.remove();
    phoneBackupStore.set({ operation: null, phase: null });
  }
}

export const exportPhoneBackup = () => run('export');
export const restorePhoneBackup = () => run('restore');
/** Bootstrap must run this before orphan-capture discovery. Safe in Expo Go. */
export const recoverPhoneBackup = () => run('recover');

export function cancelPhoneBackup(): void {
  const { phase } = phoneBackupStore.get();
  if (!native || !phase || phase === 'save' || phase === 'choose' || phase === 'cancel') return;
  cancelled = true;
  phoneBackupStore.set({ phase: 'cancel' });
  native.cancelBackup();
}
