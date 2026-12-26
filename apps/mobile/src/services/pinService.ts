/**
 * Local-first Memory Pin & camera edits (PRD AC-05).
 * Order is fixed (under per-space `withSpaceLock`):
 *  1) record dirty state in SQLite (so concurrent sync pulls never overwrite the local manifest),
 *  2) atomic write to vault/{id}/manifest.json,
 *  3) schedule follow-up sync if a sync is already in flight, or kick off background push when online.
 * Offline edits survive app restarts.
 */
import { addPendingAttachment, markDirty, recordPinChange } from '../storage/database';
import {
  deleteAttachmentFile,
  fileExists,
  importAttachment,
  isSafeRelativePath,
  readManifest,
  spaceFileUri,
  updateManifest,
} from '../storage/localVault';
import { MANIFEST_LIMITS, type CameraPose, type Manifest, type MemoryPin, type Vec3 } from '../types/contracts';
import { isoWithOffset } from '../utils/format';
import { randomId } from '../utils/ids';
import {
  resolveAttachmentRemap,
  resolveSubmittedPinPhotos,
  selectRemovedPinPhotos,
  withSpaceLock,
} from '../utils/spaceLock';
import { isOnline } from './nodeService';
import { bumpVault, requestResyncIfBusy, syncAll } from './syncService';

export interface PinDraft {
  /** Existing pin id when editing; null when creating from PIN_PLACED. */
  id: string | null;
  position: Vec3;
  title: string;
  note: string;
  /** Mix of already-stored relative paths (`attachments/...`) and freshly picked `file://` URIs. */
  photos: string[];
}

function scheduleSync(): void {
  bumpVault();
  requestResyncIfBusy();
  if (isOnline()) void syncAll();
}

export async function savePin(spaceId: string, draft: PinDraft): Promise<Manifest> {
  const title = draft.title.trim().slice(0, MANIFEST_LIMITS.pinTitleMax);
  if (!title) throw new Error('请填写记忆标题');

  const next = await withSpaceLock(spaceId, async () => {
    const before = await readManifest(spaceId);
    if (!before) throw new Error('本地空间不存在');
    if (!draft.id && before.pins.length >= MANIFEST_LIMITS.pinsMax) {
      throw new Error('该空间已达到 100 个记忆锚点上限');
    }

    // Remap any submitted stored paths (att_LOCAL -> att_SERVER), verify stored files exist,
    // and import freshly picked photos into vault/{id}/attachments/.
    const photos = await resolveSubmittedPinPhotos(spaceId, draft.photos, {
      maxPhotos: MANIFEST_LIMITS.pinPhotosMax,
      isSafeRelativePath,
      storedFileExists: (rel) => fileExists(spaceFileUri(spaceId, rel)),
      importNewPhoto: async (uri) => {
        const rel = await importAttachment(spaceId, uri);
        // Register as pending *before* the manifest references it, so attachment pruning never drops it.
        await addPendingAttachment(spaceId, rel);
        return rel;
      },
    });

    const previous = draft.id ? before.pins.find((p) => p.id === draft.id) : undefined;
    const pin: MemoryPin = {
      id: draft.id ?? randomId('pin'),
      position: draft.position,
      title,
      note: draft.note.slice(0, MANIFEST_LIMITS.pinNoteMax),
      photos,
      created_at: previous?.created_at ?? isoWithOffset(),
    };

    // Record dirty state BEFORE writing manifest.json so a concurrent pull never clobbers this edit.
    await recordPinChange(spaceId, pin.id, 'upsert');
    await markDirty(spaceId, 'pins');

    const updated = await updateManifest(spaceId, (m) => ({
      ...m,
      base_pins: m.base_pins ?? before.pins,
      pins: previous ? m.pins.map((p) => (p.id === pin.id ? pin : p)) : [...m.pins, pin],
    }));

    requestResyncIfBusy();

    // Photos removed during edit are no longer referenced: drop local copies, NEVER deleting
    // a file that was the renamed counterpart of a kept photo or is referenced by another pin.
    if (previous) {
      const otherPinPhotos = new Set(updated.pins.filter((p) => p.id !== pin.id).flatMap((p) => p.photos));
      const removed = selectRemovedPinPhotos(spaceId, previous.photos, photos, otherPinPhotos);
      for (const old of removed) {
        await deleteAttachmentFile(spaceId, old);
      }
    }
    return updated;
  });

  scheduleSync();
  return next;
}

export async function deletePin(spaceId: string, pinId: string): Promise<Manifest> {
  const next = await withSpaceLock(spaceId, async () => {
    const before = await readManifest(spaceId);
    if (!before) throw new Error('本地空间不存在');
    const removed = before.pins.find((p) => p.id === pinId);
    // Remember the deletion BEFORE updating manifest.json so concurrent pulls never resurrect it.
    await recordPinChange(spaceId, pinId, 'delete');
    await markDirty(spaceId, 'pins');
    const updated = await updateManifest(spaceId, (m) => ({
      ...m,
      base_pins: m.base_pins ?? before.pins,
      pins: m.pins.filter((p) => p.id !== pinId),
    }));
    requestResyncIfBusy();
    // Remove the now-unreferenced local copies. The contract has no attachment DELETE route,
    // so the Worker keeps its archived file; only the pins array is replaced on push.
    if (removed) {
      const otherPinPhotos = new Set(updated.pins.flatMap((p) => p.photos));
      for (const photo of removed.photos) {
        const resolved = resolveAttachmentRemap(spaceId, photo);
        if (!otherPinPhotos.has(photo) && !otherPinPhotos.has(resolved)) {
          await deleteAttachmentFile(spaceId, resolved);
          if (resolved !== photo) await deleteAttachmentFile(spaceId, photo);
        }
      }
    }
    return updated;
  });
  scheduleSync();
  return next;
}

export async function saveDefaultCamera(spaceId: string, camera: CameraPose): Promise<Manifest> {
  const fov = Math.min(MANIFEST_LIMITS.fovMax, Math.max(MANIFEST_LIMITS.fovMin, camera.fov));
  const next = await withSpaceLock(spaceId, async () => {
    await markDirty(spaceId, 'camera');
    const updated = await updateManifest(spaceId, (m) => ({ ...m, base_camera: m.base_camera ?? m.initial_camera, initial_camera: { ...camera, fov } }));
    requestResyncIfBusy();
    return updated;
  });
  scheduleSync();
  return next;
}


export async function renameSpace(spaceId: string, title: string): Promise<void> {
  const value = title.trim();
  if (!value || value.length > MANIFEST_LIMITS.titleMax) throw new Error('请输入 1 至 60 个字符');
  await withSpaceLock(spaceId, async () => {
    await markDirty(spaceId, 'meta');
    await updateManifest(spaceId, current => ({ ...current, base_title: current.base_title ?? current.title, title: value }));
  });
  scheduleSync();
}
