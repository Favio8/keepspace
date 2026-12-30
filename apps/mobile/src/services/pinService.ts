/** Local changes are journaled with their outbox entries before publishing a new manifest. */
import {
  commitDocument,
  fileExists,
  importAttachment,
  isSafeRelativePath,
  readManifest,
  spaceFileUri,
} from '../storage/localVault';
import { MANIFEST_LIMITS, type CameraPose, type Manifest, type MemoryPin, type Vec3 } from '../types/contracts';
import { isoWithOffset } from '../utils/format';
import { randomId } from '../utils/ids';
import { mergeDraft, resolveAttachmentRemap, resolveSubmittedPinPhotos, withSpaceLock } from '../utils/spaceLock';
import { isOnline } from './nodeService';
import { bumpVault, requestResyncIfBusy, syncAll } from './syncService';

export interface PinDraft {
  id: string | null;
  position: Vec3;
  title: string;
  note: string;
  photos: string[];
  /** Captured once when the editor opens, even if a pull replaces the visible pin. */
  opened?: MemoryPin;
  frame?: string;
}

function scheduleSync(): void {
  bumpVault();
  requestResyncIfBusy();
  if (isOnline()) void syncAll();
}

async function required(id: string): Promise<Manifest> {
  const m = await readManifest(id);
  if (!m) throw new Error('本地空间不存在');
  return m;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function savePin(spaceId: string, draft: PinDraft): Promise<Manifest> {
  const title = draft.title.trim().slice(0, MANIFEST_LIMITS.pinTitleMax);
  if (!title) throw new Error('请填写记忆标题');
  if (draft.photos.length > MANIFEST_LIMITS.pinPhotosMax) throw new Error('每个锚点最多保留 5 张照片');
  const next = await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    const attachments: string[] = [];
    const photos = await resolveSubmittedPinPhotos(spaceId, draft.photos, {
      maxPhotos: MANIFEST_LIMITS.pinPhotosMax,
      isSafeRelativePath,
      storedFileExists: (rel) => fileExists(spaceFileUri(spaceId, rel)),
      importNewPhoto: async (uri) => {
        const rel = await importAttachment(spaceId, uri);
        attachments.push(rel);
        return rel;
      },
    });
    const current = m.pins.find((p) => p.id === draft.id);
    const opened = draft.opened && {
      ...draft.opened,
      photos: draft.opened.photos.map((path) => resolveAttachmentRemap(spaceId, path)),
    };
    const candidate: MemoryPin = {
      id: draft.id ?? randomId('pin', 24),
      title,
      note: draft.note.slice(0, MANIFEST_LIMITS.pinNoteMax),
      photos,
      position: draft.position,
      created_at: opened?.created_at ?? current?.created_at ?? isoWithOffset(),
    };
    const pin = opened
      ? (mergeDraft(opened, candidate, current) ?? { ...candidate, id: randomId('conflict_local', 24) })
      : candidate;
    const editing = !!current && pin.id === current.id;
    const overflow = !editing && m.pins.length >= MANIFEST_LIMITS.pinsMax;
    const doc = { ...m, base_pins: m.base_pins ?? m.pins };
    if (overflow) doc.pending_pins = [...(m.pending_pins ?? []), pin];
    else doc.pins = editing ? m.pins.map((p) => (p.id === pin.id ? pin : p)) : [...m.pins, pin];
    const activeFrame = m.coordinate_frame_id ?? 'legacy';
    const frame =
      editing && same(current.position, pin.position)
        ? (m.unplaced_pins?.[pin.id] ?? activeFrame)
        : (draft.frame ?? activeFrame);
    if (frame !== activeFrame) doc.unplaced_pins = { ...doc.unplaced_pins, [pin.id]: frame };
    return commitDocument(doc, {
      kind: 'pins',
      attachments,
      pin: { id: pin.id, op: 'upsert', before: editing ? current : null, frame },
    });
  });
  scheduleSync();
  return next;
}

export async function promoteDraft(spaceId: string, pinId: string): Promise<Manifest> {
  const next = await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    const draft = m.pending_pins?.find((p) => p.id === pinId);
    if (!draft || m.pins.length >= MANIFEST_LIMITS.pinsMax) throw new Error('请先腾出一个锚点位置');
    return commitDocument(
      { ...m, pins: [...m.pins, draft], pending_pins: m.pending_pins?.filter((p) => p.id !== pinId) },
      {
        kind: 'pins',
        pin: {
          id: pinId,
          op: 'upsert',
          before: null,
          frame: m.unplaced_pins?.[pinId] ?? m.coordinate_frame_id ?? 'legacy',
        },
      },
    );
  });
  scheduleSync();
  return next;
}

/** A placement is meaningful even if the two coordinate systems use the same numbers. */
export async function repositionPin(
  spaceId: string, pinId: string, position: Vec3, frame: string, opened: MemoryPin,
): Promise<Manifest> {
  if (position.length !== 3 || !position.every(Number.isFinite)) throw new Error('请选择有效的表面位置');
  const next = await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    const current = m.pins.find(p => p.id === pinId);
    if ((m.coordinate_frame_id ?? 'legacy') !== frame) throw new Error('空间已经更新，请在新模型上重新定位');
    if (!current || opened.id !== pinId || !same(opened.position, current.position) ||
        current.created_at !== opened.created_at) throw new Error('这条记忆的位置已经变化，请重新打开');
    const pending = { ...m.unplaced_pins };
    delete pending[pinId];
    return commitDocument({
      ...m, unplaced_pins: pending, base_pins: m.base_pins ?? m.pins,
      pins: m.pins.map(p => p.id === pinId ? { ...p, position: [...position] as Vec3 } : p),
    }, {
      kind: 'pins',
      pin: { id: pinId, op: 'upsert', before: current, frame, reposition: true },
    });
  });
  scheduleSync();
  return next;
}

export async function deletePin(spaceId: string, pinId: string): Promise<Manifest> {
  const next = await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    const removed = m.pins.find((p) => p.id === pinId);
    const unplaced = { ...m.unplaced_pins };
    delete unplaced[pinId];
    // Files stay intact until acknowledged housekeeping, including drafts open during a pull.
    return commitDocument(
      {
        ...m,
        base_pins: m.base_pins ?? m.pins,
        unplaced_pins: unplaced,
        pins: m.pins.filter((p) => p.id !== pinId),
        pending_pins: m.pending_pins?.filter((p) => p.id !== pinId),
      },
      {
        kind: 'pins',
        pin: {
          id: pinId,
          op: 'delete',
          before: removed ?? null,
          frame: m.unplaced_pins?.[pinId] ?? m.coordinate_frame_id ?? 'legacy',
        },
      },
    );
  });
  scheduleSync();
  return next;
}

export async function saveDefaultCamera(spaceId: string, camera: CameraPose, frame?: string): Promise<Manifest> {
  const fov = Math.min(MANIFEST_LIMITS.fovMax, Math.max(MANIFEST_LIMITS.fovMin, camera.fov));
  const next = await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    if (frame && frame !== (m.coordinate_frame_id ?? 'legacy')) throw new Error('模型已切换，请重新选择视角');
    return commitDocument(
      { ...m, base_camera: m.base_camera ?? m.initial_camera, initial_camera: { ...camera, fov } },
      { kind: 'camera' },
    );
  });
  scheduleSync();
  return next;
}

export async function renameSpace(spaceId: string, title: string, openedTitle?: string): Promise<void> {
  const value = title.trim();
  if (!value || value.length > MANIFEST_LIMITS.titleMax) throw new Error('请输入 1 至 60 个字符');
  await withSpaceLock(spaceId, async () => {
    const m = await required(spaceId);
    await commitDocument(
      { ...m, base_title: m.base_title ?? openedTitle ?? m.title, title: value },
      { kind: 'meta' },
    );
  });
  scheduleSync();
}
