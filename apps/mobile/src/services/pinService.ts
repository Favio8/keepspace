/**
 * Local-first Memory Pin & camera edits (PRD AC-05).
 * Order is fixed: 1) atomic write to vault/{id}/manifest.json, 2) mark dirty in SQLite,
 * 3) best-effort background push when the node is online. Offline edits survive app restarts.
 */
import { addPendingAttachment, markDirty, recordPinChange } from '../storage/database';
import { deleteAttachmentFile, importAttachment, readManifest, updateManifest } from '../storage/localVault';
import { MANIFEST_LIMITS, type CameraPose, type Manifest, type MemoryPin, type Vec3 } from '../types/contracts';
import { isoWithOffset } from '../utils/format';
import { randomId } from '../utils/ids';
import { isOnline } from './nodeService';
import { bumpVault, syncAll } from './syncService';

export interface PinDraft {
  /** Existing pin id when editing; null when creating from PIN_PLACED. */
  id: string | null;
  position: Vec3;
  title: string;
  note: string;
  /** Mix of already-stored relative paths (`attachments/...`) and freshly picked `file://` URIs. */
  photos: string[];
}

function isStoredPath(p: string): boolean {
  return p.startsWith('attachments/');
}

function scheduleSync(): void {
  bumpVault();
  if (isOnline()) void syncAll();
}

export async function savePin(spaceId: string, draft: PinDraft): Promise<Manifest> {
  const title = draft.title.trim().slice(0, MANIFEST_LIMITS.pinTitleMax);
  if (!title) throw new Error('请填写记忆标题');
  const before = await readManifest(spaceId);
  if (!before) throw new Error('本地空间不存在');
  if (!draft.id && before.pins.length >= MANIFEST_LIMITS.pinsMax) {
    throw new Error('该空间已达到 100 个记忆锚点上限');
  }

  // Copy newly picked photos into vault/{id}/attachments/ immediately.
  const photos: string[] = [];
  for (const p of draft.photos.slice(0, MANIFEST_LIMITS.pinPhotosMax)) {
    if (isStoredPath(p)) {
      photos.push(p);
    } else {
      const rel = await importAttachment(spaceId, p);
      // Register as pending *before* the manifest references it, so a concurrent pull's
      // attachment pruning never deletes a photo that is about to be saved.
      await addPendingAttachment(spaceId, rel);
      photos.push(rel);
    }
  }

  const previous = draft.id ? before.pins.find((p) => p.id === draft.id) : undefined;
  const pin: MemoryPin = {
    id: draft.id ?? randomId('pin'),
    position: draft.position,
    title,
    note: draft.note.slice(0, MANIFEST_LIMITS.pinNoteMax),
    photos,
    created_at: previous?.created_at ?? isoWithOffset(),
  };

  const next = await updateManifest(spaceId, (m) => ({
    ...m,
    pins: previous ? m.pins.map((p) => (p.id === pin.id ? pin : p)) : [...m.pins, pin],
  }));

  await recordPinChange(spaceId, pin.id, 'upsert');
  await markDirty(spaceId, 'pins');

  // Photos removed during edit are no longer referenced: drop the local copies.
  if (previous) {
    for (const old of previous.photos) {
      if (!photos.includes(old)) await deleteAttachmentFile(spaceId, old);
    }
  }
  scheduleSync();
  return next;
}

export async function deletePin(spaceId: string, pinId: string): Promise<Manifest> {
  let removed: MemoryPin | undefined;
  const next = await updateManifest(spaceId, (m) => {
    removed = m.pins.find((p) => p.id === pinId);
    return { ...m, pins: m.pins.filter((p) => p.id !== pinId) };
  });
  // Remember the deletion so merge-on-push removes it remotely instead of resurrecting it.
  await recordPinChange(spaceId, pinId, 'delete');
  await markDirty(spaceId, 'pins');
  // Remove the now-unreferenced local copies. The contract has no attachment DELETE route,
  // so the Worker keeps its archived file; only the pins array is replaced on push.
  if (removed) {
    for (const photo of removed.photos) await deleteAttachmentFile(spaceId, photo);
  }
  scheduleSync();
  return next;
}

export async function saveDefaultCamera(spaceId: string, camera: CameraPose): Promise<Manifest> {
  const fov = Math.min(MANIFEST_LIMITS.fovMax, Math.max(MANIFEST_LIMITS.fovMin, camera.fov));
  const next = await updateManifest(spaceId, (m) => ({ ...m, initial_camera: { ...camera, fov } }));
  await markDirty(spaceId, 'camera');
  scheduleSync();
  return next;
}
