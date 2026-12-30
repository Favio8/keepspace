/**
 * One-time app start-up. Order matters:
 *  1. SQLite migrate (settings, upload_tasks, pending_sync, pending_attachments, pin_changes)
 *  2. phone Vault root folder
 *  3. upload queue + sync service register their `onNodeOnline` listeners
 *  4. node service loads credentials and starts the heartbeat (may fire "online" right away)
 *  5. upload queue pumps once credentials are loaded
 *  6. offline viewer HTML materialisation is deferred past initial interactions so cold start is instant
 */
import { InteractionManager } from 'react-native';

import { getDb } from '../storage/database';
import { ensureDir, recoverEdits, vaultRoot } from '../storage/localVault';
import { ensureOfflineViewer } from '../viewer/offlineViewerHtml';
import { initNodeService } from './nodeService';
import { initSyncService } from './syncService';
import { initUploadQueue, pump } from './uploadQueue';
import { recoverPhoneBackup } from './phoneBackup';
import { initDeviceJobs } from './deviceReconstruction';

let booting: Promise<void> | null = null;

export function bootstrap(): Promise<void> {
  if (!booting) {
    booting = (async () => {
      await getDb();
      await ensureDir(vaultRoot());
      await recoverEdits();
      await recoverPhoneBackup();
      await initUploadQueue();
      await initDeviceJobs();
      initSyncService();
      await initNodeService();
      void pump();
      InteractionManager.runAfterInteractions(() => {
        void ensureOfflineViewer().catch(() => undefined);
      });
    })().catch((e: unknown) => {
      booting = null;
      throw e;
    });
  }
  return booting;
}
