/** Local originals live independently of uploads, jobs, and model cache eviction. */
import * as FS from 'expo-file-system';

import { deleteSetting, getSetting, insertUploadTask, setSetting, temporaryTakes, updateUploadTask } from '../storage/database';
import { MANIFEST_LIMITS, UPLOAD_LIMITS, type CapturePreset, type SpaceLocation } from '../types/contracts';
import type { UploadTask } from '../types/local';
import { defaultCaptureTitle, isoWithOffset } from '../utils/format';
import { uuid } from '../utils/ids';
import { readVideoMetadata } from '../utils/videoMetadata';

export const CAPTURE_DIR = (FS.documentDirectory ?? 'file:///') + 'captures/';
const TAKE_NAME = /^([a-zA-Z0-9_-]+)\.(mp4|mov)$/i;
const JOURNAL = 'temporary-take:';
const CAMERA_MARKER = 'active-camera-take';
const CAMERA_OUTPUT = /^[a-f0-9-]{36}\.(mp4|mov)$/i;
const TEMPORARY_NOTE = '原片还在临时目录，请立即导出或清理空间后重试保存';

export interface EnqueueParams {
  sourceUri: string;
  /** Picker results may be temporary copies. A file outside our own cache must never be moved. */
  imported?: boolean;
  filename?: string;
  title?: string;
  capturedAt?: string;
  location?: SpaceLocation | null;
  extractAudio: boolean;
  preset?: CapturePreset;
  durationSec: number;
}

type Handoff = { id: string; ext: 'mp4' | 'mov'; bytes: number; take: EnqueueParams };

interface CameraMarker {
  at: number;
  extractAudio: boolean;
  existing: string[];
}

/** Expo returns a URI only after CameraX / AVFoundation has closed the file. A small marker
 * covers the gap between native finalization and the JS recording promise resolving. */
export async function beginCameraTake(at: Date, extractAudio: boolean): Promise<void> {
  if (!FS.cacheDirectory) return;
  const existing = await FS.readDirectoryAsync(FS.cacheDirectory + 'Camera/').catch(() => []);
  const marker: CameraMarker = { at: at.getTime(), extractAudio, existing: existing.filter(n => CAMERA_OUTPUT.test(n)) };
  await setSetting(CAMERA_MARKER, JSON.stringify(marker));
}

export async function finishCameraTake(): Promise<void> {
  await deleteSetting(CAMERA_MARKER).catch(() => undefined);
}

async function recoverCameraTake(tasks: UploadTask[]): Promise<UploadTask | null> {
  if (!FS.cacheDirectory) return null;
  const json = await getSetting(CAMERA_MARKER);
  if (!json) return null;
  const marker: CameraMarker = JSON.parse(json);
  if (!Number.isFinite(marker?.at) || !Array.isArray(marker.existing)) return null;
  const capturedAt = isoWithOffset(new Date(marker.at));
  if (tasks.some(t => t.capturedAt === capturedAt)) {
    await finishCameraTake();
    return null;
  }
  const dir = FS.cacheDirectory + 'Camera/';
  const names = await FS.readDirectoryAsync(dir);
  for (const name of names) {
    if (!CAMERA_OUTPUT.test(name) || marker.existing.includes(name)) continue;
    const uri = dir + name;
    const stat = await FS.getInfoAsync(uri);
    if (!stat.exists || stat.isDirectory || !stat.size ||
        stat.modificationTime * 1000 < marker.at - 2000 ||
        stat.modificationTime * 1000 > marker.at + (UPLOAD_LIMITS.maxDurationSec + 30) * 1000) continue;
    // An unfinalized MP4 often has an mdat but no usable movie header. Leave it untouched.
    const meta = await readVideoMetadata(uri, stat.size);
    if (!meta.durationSec || tasks.some(t => t.fileUri === uri)) continue;
    const task = await saveLocalCapture({
      sourceUri: uri, capturedAt, extractAudio: marker.extractAudio, durationSec: meta.durationSec,
    });
    await finishCameraTake();
    return task;
  }
  return null;
}

export class CaptureSaveError extends Error {
  constructor(readonly take: EnqueueParams, message: string) {
    super(message);
  }
}

export function isStoredCapture(uri: string): boolean {
  return !!FS.documentDirectory && uri.startsWith(CAPTURE_DIR) && TAKE_NAME.test(uri.slice(CAPTURE_DIR.length));
}

export function captureLimit(task: Pick<UploadTask, 'totalSize' | 'durationSec'>): string | null {
  if (task.totalSize > UPLOAD_LIMITS.maxTotalSize) return '原片超过 2 GiB，可导出裁剪后再导入生成';
  if (task.durationSec > UPLOAD_LIMITS.maxDurationSec) return '原片超过 3 分钟，可导出裁剪后再导入生成';
  return null;
}

export function videoMimeType(file: string): string {
  return /\.mov$/i.test(file) ? 'video/quicktime' : 'video/mp4';
}

function isAppCache(uri: string): boolean {
  return !!FS.cacheDirectory && uri.startsWith(FS.cacheDirectory) && !uri.includes('/../');
}

export async function deleteStoredCapture(uri: string): Promise<void> {
  if (isStoredCapture(uri) || isAppCache(uri)) await FS.deleteAsync(uri, { idempotent: true });
}

async function fileSize(uri: string): Promise<number> {
  const file = await FS.getInfoAsync(uri);
  return file.exists && !file.isDirectory && Number.isSafeInteger(file.size) ? file.size : 0;
}

function destination(handoff: Handoff): string {
  return CAPTURE_DIR + handoff.id + '.' + handoff.ext;
}

function makeHandoff(take: EnqueueParams, bytes: number, id = uuid()): Handoff {
  const ext = /\.mov$/i.test(take.filename ?? take.sourceUri) ? 'mov' : 'mp4';
  return { id, ext, bytes, take };
}

function parseHandoff(value: string): Handoff | null {
  try {
    const entry = JSON.parse(value) as Handoff;
    if (entry?.take && typeof entry.take.sourceUri === 'string' && /^[a-zA-Z0-9_-]+$/.test(entry.id) &&
        (entry.ext === 'mp4' || entry.ext === 'mov') && Number.isSafeInteger(entry.bytes) && entry.bytes > 0) return entry;
  } catch {
    // Preview 2 stored a plain URI.
  }
  return null;
}

async function forget(source: string): Promise<void> {
  await deleteSetting(JOURNAL + source).catch(() => undefined);
}

/**
 * A single journal entry knows both paths and the take metadata. If the process dies after
 * rename but before the task row is committed, startup can recover the same ID and options.
 */
async function persist(handoff: Handoff): Promise<string> {
  const { take, bytes } = handoff;
  const source = take.sourceUri;
  if (isStoredCapture(source)) return source;
  if (!FS.documentDirectory) throw new Error('手机相册目录暂时不可用');
  const dest = destination(handoff);
  await setSetting(JOURNAL + source, JSON.stringify(handoff)).catch(() => undefined);
  await FS.makeDirectoryAsync(CAPTURE_DIR, { intermediates: true });
  const part = dest + '.part';
  if (await fileSize(dest)) throw new Error('原片编号已存在');
  if (isAppCache(source)) {
    try {
      await FS.moveAsync({ from: source, to: dest });
      return dest;
    } catch {
      // A native move can complete even if the JS caller never receives its acknowledgement.
      if (await fileSize(dest) === bytes) return dest;
    }
  }
  try {
    await FS.copyAsync({ from: source, to: part });
    if (await fileSize(part) !== bytes || await fileSize(source) !== bytes) throw new Error('复制未完成');
    await FS.moveAsync({ from: part, to: dest });
    if (isAppCache(source)) await deleteStoredCapture(source).catch(() => undefined);
    return dest;
  } catch (error) {
    // Only clean our own partial copy while the source remains intact.
    if (await fileSize(source).catch(() => 0) === bytes) {
      await FS.deleteAsync(part, { idempotent: true }).catch(() => undefined);
    }
    if (await fileSize(dest).catch(() => 0) === bytes) return dest;
    throw error;
  }
}

async function commitTake(h: Handoff, uri: string, manualPause?: string): Promise<UploadTask> {
  const { take, bytes } = h;
  const stored = isStoredCapture(uri);
  const meta = await readVideoMetadata(uri, bytes);
  const at = (take.imported && meta.recordedAt) || new Date(take.capturedAt ?? Date.now());
  const date = Number.isFinite(at.getTime()) ? at : new Date();
  const durationSec = meta.durationSec ?? (Number.isFinite(take.durationSec) ? Math.max(0, take.durationSec) : 0);
  const now = new Date().toISOString();
  const task: UploadTask = {
    id: h.id,
    fileUri: uri,
    nodeId: null,
    filename: 'capture.' + h.ext,
    totalSize: bytes,
    chunkSize: UPLOAD_LIMITS.defaultChunkSize,
    sha256: null,
    title: take.title?.trim().slice(0, MANIFEST_LIMITS.titleMax) || defaultCaptureTitle(take.location?.name ?? null, date),
    capturedAt: take.capturedAt && !take.imported ? take.capturedAt : isoWithOffset(date),
    location: take.location ?? null,
    extractAudio: take.extractAudio && meta.hasAudio !== false,
    preset: take.preset ?? 'balanced',
    engine: null,
    durationSec,
    uploadId: null,
    totalChunks: Math.ceil(bytes / UPLOAD_LIMITS.defaultChunkSize),
    receivedChunks: [],
    hashedBytes: 0,
    sha256State: null,
    sha256Chunks: 0,
    status: !stored ? 'retained' : manualPause ? 'paused' : 'local',
    jobId: null,
    spaceId: null,
    error: !stored ? TEMPORARY_NOTE : manualPause ?? null,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await insertUploadTask(task);
  } catch {
    throw new CaptureSaveError({ ...take, sourceUri: uri }, stored
      ? '原片已保存，暂时无法添加到相册。请重试或重新打开应用。'
      : TEMPORARY_NOTE);
  }
  if (take.sourceUri !== uri || !stored) await forget(take.sourceUri);
  return task;
}

/** This entry point always creates a local original. Only an explicit submission can start a transfer. */
export async function saveLocalCapture(take: EnqueueParams): Promise<UploadTask> {
  const bytes = await fileSize(take.sourceUri);
  if (bytes <= 0) throw new Error('没有读到有效视频，请检查手机存储');
  const storedName = isStoredCapture(take.sourceUri) ? TAKE_NAME.exec(take.sourceUri.slice(CAPTURE_DIR.length)) : null;
  const h = makeHandoff(take, bytes, storedName?.[1]);
  return commitTake(h, await persist(h).catch(() => take.sourceUri));
}

/** Repair an indexed cache-only take without creating a second task or consenting to an upload. */
export async function storeTemporaryCapture(task: UploadTask): Promise<UploadTask> {
  if (isStoredCapture(task.fileUri)) return task;
  if (!/^[a-zA-Z0-9_-]+$/.test(task.id)) throw new Error('原片编号无效，请先导出');
  const h = makeHandoff({ ...task, sourceUri: task.fileUri }, task.totalSize, task.id);
  const dest = destination(h);
  if (await fileSize(dest) !== task.totalSize) {
    if (await fileSize(task.fileUri) !== task.totalSize) throw new Error('临时录像不完整，请先导出仍可读取的内容');
    await persist(h);
  }
  const next = { fileUri: dest, status: 'local' as const, error: null };
  await updateUploadTask(task.id, next);
  await forget(task.fileUri);
  return { ...task, ...next, updatedAt: new Date().toISOString() };
}

/** Recover handoffs before scanning legacy orphans. A corrupt entry must not hide other recordings. */
export async function recoverCaptures(tasks: UploadTask[], manualPause: string): Promise<UploadTask[]> {
  const all = new Map(tasks.map(t => [t.id, t]));
  const known = new Set(tasks.map(t => t.fileUri));
  for (const value of await temporaryTakes()) {
    const h = parseHandoff(value);
    const source = h?.take.sourceUri ?? value;
    if (!source.startsWith('file://')) continue;
    try {
      const existing = h && all.get(h.id);
      if (existing && existing.fileUri === source && !isStoredCapture(source)) {
        all.set(existing.id, await storeTemporaryCapture(existing));
      } else if (known.has(source) || (h && known.has(destination(h)))) {
        await forget(source);
      } else if (h && await fileSize(destination(h)) === h.bytes) {
        const saved = await commitTake(h, destination(h));
        all.set(saved.id, saved);
        known.add(saved.fileUri);
      } else {
        const bytes = await fileSize(source);
        if (!bytes) {
          if (!h) await forget(source);
          continue;
        }
        if (h && h.bytes !== bytes) continue;
        const entry = h ?? makeHandoff({ sourceUri: source, durationSec: 0, extractAudio: true }, bytes);
        const saved = await commitTake(entry, await persist(entry).catch(() => source), h ? undefined : manualPause);
        all.set(saved.id, saved);
        known.add(saved.fileUri);
      }
    } catch {
      // The handoff record remains available for another launch.
    }
  }
  const dir = await FS.getInfoAsync(CAPTURE_DIR);
  if (dir.exists && dir.isDirectory) {
    for (const name of await FS.readDirectoryAsync(CAPTURE_DIR)) {
      const match = TAKE_NAME.exec(name);
      const uri = CAPTURE_DIR + name;
      if (!match || all.has(match[1]) || known.has(uri)) continue;
      try {
        const stat = await FS.getInfoAsync(uri);
        if (!stat.exists || stat.isDirectory || !stat.size) continue;
        const take: EnqueueParams = {
          sourceUri: uri, extractAudio: true, durationSec: 0, filename: name,
          capturedAt: isoWithOffset(new Date(stat.modificationTime * 1000 || Date.now())),
        };
        const saved = await commitTake(makeHandoff(take, stat.size, match[1]), uri, manualPause);
        all.set(saved.id, saved);
      } catch {
        // Never erase or auto-submit a file we could not recover.
      }
    }
  }
  const completed = [...all.values()];
  const recovered = await recoverCameraTake(completed).catch(() => null);
  if (recovered) completed.push(recovered);
  return completed;
}
