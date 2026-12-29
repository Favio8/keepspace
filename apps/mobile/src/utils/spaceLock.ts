/**
 * Per-space async serialization lock and local->server attachment path remap registry.
 *
 * Kept dependency-free (no expo / react-native imports) so both services and unit tests can
 * share the exact concurrency and photo-preservation rules without circular imports.
 */

import type { MemoryPin } from '../types/contracts';

/** Same field rules as the Worker, for the open editor and for capacity conflicts. */
export function mergeDraft(opened: MemoryPin, draft: MemoryPin, current?: MemoryPin): MemoryPin | null {
  if (!current) return null;
  const result = { ...current };
  for (const field of ['title', 'note', 'photos', 'position', 'created_at'] as const) {
    const base = JSON.stringify(opened[field]);
    const next = JSON.stringify(draft[field]);
    if (next === base) continue;
    const remote = JSON.stringify(current[field]);
    if (remote !== base && remote !== next) return null;
    Object.assign(result, { [field]: draft[field] });
  }
  return result;
}

const spaceLocks = new Map<string, Promise<unknown>>();

/**
 * Serializes high-level manifest/attachment mutations per `spaceId` (pin save/delete,
 * camera save, attachment rename, pin push merge, pull manifest write & prune).
 * Separate from `localVault.ts`'s low-level `manifestLocks` so nested `updateManifest()` calls
 * inside `withSpaceLock()` never deadlock.
 */
export function withSpaceLock<R>(spaceId: string, fn: () => Promise<R>): Promise<R> {
  const prev = spaceLocks.get(spaceId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  spaceLocks.set(spaceId, tail);
  void tail.then(() => {
    if (spaceLocks.get(spaceId) === tail) spaceLocks.delete(spaceId);
  });
  return run;
}

// Per-space localPath -> serverPath remap table populated when pushAttachments() renames files.
const attachmentRemaps = new Map<string, Map<string, string>>();

export function recordAttachmentRemap(spaceId: string, localPath: string, serverPath: string): void {
  if (!localPath || !serverPath || localPath === serverPath) return;
  let table = attachmentRemaps.get(spaceId);
  if (!table) {
    table = new Map<string, string>();
    attachmentRemaps.set(spaceId, table);
  }
  table.set(localPath, serverPath);
}

/** Follows any recorded `localPath -> serverPath` remap chain for `spaceId` (cycle-safe). */
export function resolveAttachmentRemap(spaceId: string, relPath: string): string {
  const table = attachmentRemaps.get(spaceId);
  if (!table) return relPath;
  let current = relPath;
  const visited = new Set<string>();
  while (table.has(current) && !visited.has(current)) {
    visited.add(current);
    const next = table.get(current);
    if (!next) break;
    current = next;
  }
  return current;
}

export function clearAttachmentRemaps(spaceId: string): void {
  attachmentRemaps.delete(spaceId);
}

export function clearAllAttachmentRemaps(): void {
  attachmentRemaps.clear();
}

export interface ResolvePinPhotosDeps {
  maxPhotos: number;
  isSafeRelativePath: (rel: string) => boolean;
  storedFileExists: (rel: string) => Promise<boolean>;
  importNewPhoto: (uri: string) => Promise<string>;
}

/**
 * Resolves a submitted pin photo list (mix of stored `attachments/...` paths and freshly picked
 * `file://`/`content://` URIs):
 *  - Remaps stored paths via the space's attachment remap table
 *  - Verifies stored files exist on disk (preferring the remapped canonical path)
 *  - Imports freshly picked photos via `importNewPhoto`
 *  - Deduplicates and caps to `maxPhotos`
 */
export async function resolveSubmittedPinPhotos(
  spaceId: string,
  submitted: readonly string[],
  deps: ResolvePinPhotosDeps,
): Promise<string[]> {
  const out: string[] = [];
  for (const raw of submitted.slice(0, deps.maxPhotos)) {
    if (raw.startsWith('attachments/')) {
      const remapped = resolveAttachmentRemap(spaceId, raw);
      // A valid server reference survives an incomplete local cache.
      if (!deps.isSafeRelativePath(remapped)) throw new Error('照片引用无效，请重新选择');
      if (!out.includes(remapped)) out.push(remapped);
    } else {
      const rel = await deps.importNewPhoto(raw);
      if (!out.includes(rel)) out.push(rel);
    }
  }
  return out;
}

/**
 * Returns the subset of `previousPhotos` that are no longer kept by this pin (and not referenced
 * by any other pin). Never returns a path whose remapped counterpart is in `keptPhotos`, so an
 * edit submitted with a pre-rename `att_LOCAL` path can never delete the renamed `att_SERVER` file.
 */
export function selectRemovedPinPhotos(
  spaceId: string,
  previousPhotos: readonly string[],
  keptPhotos: readonly string[],
  otherPinPhotos?: ReadonlySet<string>,
): string[] {
  const keptCanonical = new Set<string>();
  for (const p of keptPhotos) {
    keptCanonical.add(p);
    keptCanonical.add(resolveAttachmentRemap(spaceId, p));
  }
  if (otherPinPhotos) {
    for (const p of otherPinPhotos) {
      keptCanonical.add(p);
      keptCanonical.add(resolveAttachmentRemap(spaceId, p));
    }
  }
  const table = attachmentRemaps.get(spaceId);
  if (table) {
    // If a kept path is the target of a remap, treat its pre-rename source as kept too.
    for (const [src, dst] of table.entries()) {
      const finalDst = resolveAttachmentRemap(spaceId, dst);
      if (keptCanonical.has(dst) || keptCanonical.has(finalDst)) {
        keptCanonical.add(src);
        keptCanonical.add(dst);
        keptCanonical.add(finalDst);
      }
    }
  }

  const toDelete: string[] = [];
  for (const old of previousPhotos) {
    const resolvedOld = resolveAttachmentRemap(spaceId, old);
    if (keptCanonical.has(old) || keptCanonical.has(resolvedOld)) continue;
    if (!toDelete.includes(old)) toDelete.push(old);
  }
  return toDelete;
}
