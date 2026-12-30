import { Asset } from 'expo-asset';
import * as FS from 'expo-file-system';
import { ensureDir, fileSize, isManifest, readManifest, spaceDir, spaceFileUri, writeManifestAtomic } from '../storage/localVault';
import type { Manifest } from '../types/contracts';
import { withSpaceLock } from '../utils/spaceLock';
import { bumpVault } from './syncService';

export const studyCover: number = require('../../assets/example/cover.jpg');
const ID = 'local~sample_study';

/** The example is local and opt-in. Never send it through a user's capture queue. */
export async function openExample(): Promise<string> {
  await withSpaceLock(ID, async () => {
    const original: unknown = require('../../assets/example/manifest.json');
    if (!isManifest(original)) throw new Error('请更新应用以打开示例空间');
    const existing = await readManifest(ID);
    const manifest: Manifest = existing ?? {
      ...original, id: ID, location: null, coordinate_frame_id: 'example_v1', model_version: 'example_v1',
      assets: { splat: 'scene.spz', cover: 'cover.jpg', ambient_audio: null, raw_video: null },
    };
    await ensureDir(spaceDir(ID));
    for (const [name, source] of [['scene.spz', require('../../assets/example/scene.spz') as number], ['cover.jpg', studyCover]] as const) {
      const asset = Asset.fromModule(source);
      await asset.downloadAsync();
      if (!asset.localUri) throw new Error('示例资源暂不可用，请稍后重试');
      const dest = spaceFileUri(ID, name);
      const part = dest + '.part';
      const expected = await fileSize(asset.localUri);
      if (expected > 0 && (await fileSize(dest)) === expected) continue;
      await FS.deleteAsync(part, { idempotent: true });
      await FS.copyAsync({ from: asset.localUri, to: part });
      const bytes = await fileSize(part);
      if (!bytes || (expected && bytes !== expected)) throw new Error('请检查可用空间后重新打开示例');
      await FS.moveAsync({ from: part, to: dest });
    }
    if (!existing) await writeManifestAtomic(manifest);
  });
  bumpVault();
  return ID;
}
