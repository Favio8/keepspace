/**
 * One-time app start-up. Order matters:
 *  1. SQLite migrate (settings, upload_tasks, pending_sync, pending_attachments)
 *  2. phone Vault root folder
 *  3. upload queue + sync service register their `onNodeOnline` listeners
 *  4. node service loads credentials and starts the heartbeat (may fire "online" right away)
 *  5. offline viewer HTML is materialised to file:// in the background
 */
import { getDb } from '../storage/database';
import { ensureDir, vaultRoot } from '../storage/localVault';
import { ensureOfflineViewer } from '../viewer/offlineViewerHtml';
import { initNodeService } from './nodeService';
import { initSyncService } from './syncService';
import { initUploadQueue } from './uploadQueue';

let booting: Promise<void> | null = null;

export function bootstrap(): Promise<void> {
  if (!booting) {
    booting = (async () => {
      await getDb();
      await ensureDir(vaultRoot());
      await initUploadQueue();
      initSyncService();
      await initNodeService();
      void ensureOfflineViewer().catch(() => undefined);
    })().catch((e: unknown) => {
      booting = null;
      throw e;
    });
  }
  return booting;
}
