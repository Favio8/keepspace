/** Local work never depends on a paired node. Android publishes an immutable directory
 * after native validation. SQLite is a recoverable index, not the model's commit marker. */
import { requireOptionalNativeModule } from 'expo';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { Platform } from 'react-native';

import { createStore } from '../state/store';
import { getDb, getSetting, getUploadTask, setSetting } from '../storage/database';
import { fileSize, localAsset, readManifest, spaceFileUri } from '../storage/localVault';
import type { Manifest } from '../types/contracts';
import type { UploadTask } from '../types/local';
import { randomId } from '../utils/ids';
import { captureLimit, isStoredCapture } from './captureStorage';
import { bumpVault, configureMobileBudget } from './syncService';

export type DeviceState = 'running' | 'ready' | 'failed' | 'paused';
export interface DeviceJob {
  spaceId: string;
  state: DeviceState;
  detail: string;
}
interface DeviceRow {
  take_id: string;
  space_id: string;
  state: DeviceState;
  detail: string;
}
interface NativeReconstruction {
  lowMemory(): boolean;
  canAutoGenerate(): boolean;
  generate(request: string): Promise<{ hasAudio: boolean }>;
  thumbnail(uri: string): Promise<string | null>;
  cancel(spaceId: string): void;
  recover(spaceId: string): Promise<void>;
  addListener(name: 'onDeviceProgress', listener: (e: { spaceId: string; label: string; progress: number }) => void): {
    remove(): void;
  };
}

const native = Platform.OS === 'android'
  ? requireOptionalNativeModule<NativeReconstruction>('KeepSpaceReconstruction') : null;
const TAG = 'keepspace-device-render';
const AUTO_KEY = 'automatic_device_render';
const OWNED = /^local~device_[a-f0-9]{24}$/;
export const canGenerateHere = !!native;
export const deviceStore = createStore({
  activeId: null as string | null, progress: 0, stage: '', jobs: {} as Record<string, DeviceJob>, auto: true,
});
let stopping = false;

export function captureThumbnail(task: UploadTask): Promise<string | null> {
  return native && isStoredCapture(task.fileUri) ? native.thumbnail(task.fileUri) : Promise.resolve(null);
}

async function saveJob(takeId: string, job: DeviceJob): Promise<void> {
  const db = await getDb();
  await db.runAsync('INSERT OR REPLACE INTO device_jobs (take_id,space_id,state,detail,updated_at) VALUES (?,?,?,?,?)',
    takeId, job.spaceId, job.state, job.detail, Date.now());
  deviceStore.set(prev => ({ jobs: { ...prev.jobs, [takeId]: job } }));
}

export async function setAutomaticGeneration(auto: boolean): Promise<void> {
  await setSetting(AUTO_KEY, auto ? '1' : '0');
  deviceStore.set({ auto });
}

/** A crash between the final directory rename and the Promise resolving still yields a usable scene. */
async function published(takeId: string, spaceId: string): Promise<Manifest | null> {
  if (!OWNED.test(spaceId)) return null;
  const m = await readManifest(spaceId);
  if (!m || m.reconstruction.engine !== 'device' || m.local_capture_id !== takeId ||
      m.publication !== 'final' || !m.model_sha256 || m.reconstruction.splat_count <= 0) return null;
  const bytes = await fileSize(spaceFileUri(m.id, localAsset(m, 'splat')));
  return bytes === 32 * m.reconstruction.splat_count ? m : null;
}

export async function initDeviceJobs(): Promise<void> {
  if (native) configureMobileBudget(native.lowMemory());
  const db = await getDb();
  deviceStore.set({ auto: (await getSetting(AUTO_KEY)) !== '0' });
  const rows = await db.getAllAsync<DeviceRow>('SELECT take_id,space_id,state,detail FROM device_jobs');
  const jobs: Record<string, DeviceJob> = {};
  for (const row of rows) {
    if (!OWNED.test(row.space_id)) continue;
    const job: DeviceJob = { spaceId: row.space_id, state: row.state, detail: row.detail };
    if (job.state === 'running') {
      await native?.recover(job.spaceId).catch(() => undefined);
      const saved = await published(row.take_id, job.spaceId).catch(() => null);
      job.state = saved ? 'ready' : 'paused';
      job.detail = saved ? '' : '上次生成中断，原片已保留。可重新生成。';
      await saveJob(row.take_id, job);
    }
    jobs[row.take_id] = job;
  }
  deviceStore.set({ jobs });
}

/** Restored spaces have new, independent IDs and may have no matching job row. */
export function reconcileDeviceSpaces(items: readonly { manifest: Manifest | null; cached: boolean }[]): void {
  const { activeId, jobs } = deviceStore.get();
  const saved = new Map<string, Manifest>();
  for (const item of items) {
    const m = item.manifest;
    if (item.cached && m?.local_capture_id && m.id.startsWith('local~')) {
      const prior = saved.get(m.local_capture_id);
      if (!prior || Date.parse(m.reconstruction.created_at) > Date.parse(prior.reconstruction.created_at))
        saved.set(m.local_capture_id, m);
    }
  }
  const next = { ...jobs };
  let changed = false;
  for (const [id, job] of Object.entries(jobs)) {
    if (id !== activeId && job.state === 'ready' && !saved.has(id)) {
      delete next[id];
      changed = true;
    }
  }
  for (const [id, m] of saved) {
    if (id === activeId || (next[id] && next[id].state !== 'ready') || next[id]?.spaceId === m.id) continue;
    next[id] = { spaceId: m.id, state: 'ready', detail: '' };
    changed = true;
  }
  if (changed) deviceStore.set({ jobs: next });
}

export function stopDeviceGeneration(takeId: string): void {
  const { activeId, jobs } = deviceStore.get();
  if (!native || activeId !== takeId || stopping) return;
  stopping = true;
  deviceStore.set({ stage: '正在停止' });
  if (jobs[takeId]?.state === 'running') native.cancel(jobs[takeId].spaceId);
}

export async function generateDeviceSpace(takeId: string, automatic = false): Promise<void> {
  if (!native) throw new Error('本机生成功能需要安装 KeepSpace 安卓完整包');
  const current = deviceStore.get();
  if (automatic && (!current.auto || current.activeId || current.jobs[takeId] || !native.canAutoGenerate())) return;
  if (current.activeId) throw new Error('另一段视频正在生成，请稍后再试');
  const id = 'local~' + randomId('device', 24);
  let committed = false;
  let subscription: { remove(): void } | undefined;
  stopping = false;
  deviceStore.set({ activeId: takeId, stage: '正在检查原片', progress: 0 });
  try {
    const task = await getUploadTask(takeId);
    if (!task || !isStoredCapture(task.fileUri)) throw new Error('请先将原片保存到手机');
    if (automatic && (task.durationSec < 3 || captureLimit(task) || task.status !== 'local')) return;
    const limit = captureLimit(task);
    if (limit) throw new Error(limit);
    await saveJob(takeId, { state: 'running', spaceId: id, detail: '' });
    subscription = native.addListener('onDeviceProgress', event => {
      if (event.spaceId !== id || stopping || !Number.isFinite(event.progress)) return;
      deviceStore.set(prev => ({
        stage: event.label, progress: Math.max(prev.progress, Math.min(0.99, event.progress)),
      }));
    });
    await activateKeepAwakeAsync(TAG).catch(() => undefined);
    if (stopping) throw new Error('已停止生成');
    await native.generate(JSON.stringify({
      spaceId: id, takeId, title: task.title, uri: task.fileUri, bytes: task.totalSize,
      capturedAt: task.capturedAt, createdAt: new Date().toISOString(), location: task.location,
      preset: task.preset, extractAudio: task.extractAudio,
    }));
    const final = await published(takeId, id);
    if (!final) throw new Error('本机模型尚未通过完整性检查');
    committed = true;
    const detail = [final.reconstruction.partial && '部分视角未能还原',
      task.extractAudio && !final.assets.ambient_audio && '未提取到环境音'].filter(Boolean).join(' · ');
    await saveJob(takeId, { spaceId: id, state: 'ready', detail });
  } catch (error) {
    // Files take precedence if the DB was temporarily full or the native reply was lost.
    const saved = committed || !!(await published(takeId, id).catch(() => null));
    const cancelled = stopping || (error as { code?: string })?.code === 'ERR_CANCELLED';
    const job: DeviceJob = {
      spaceId: id, state: saved ? 'ready' : cancelled ? 'paused' : 'failed',
      detail: saved ? '' : cancelled ? '已停止生成，原片仍在手机上' :
        error instanceof Error ? error.message : '本机生成中断，原片已保留',
    };
    await saveJob(takeId, job).catch(() => deviceStore.set(s => ({ jobs: { ...s.jobs, [takeId]: job } })));
    committed = saved;
  } finally {
    subscription?.remove();
    void deactivateKeepAwake(TAG).catch(() => undefined);
    deviceStore.set({ activeId: null, progress: 0, stage: '' });
    stopping = false;
    if (committed) bumpVault();
  }
}
