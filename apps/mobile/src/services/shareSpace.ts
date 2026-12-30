/** Produce a portable, stream-written archive. The caller opens the system share sheet. */
import * as FS from 'expo-file-system';
import { File } from 'expo-file-system/next';
import { shareAsync } from 'expo-sharing';
import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { readManifest, spaceFileUri, fileSize } from '../storage/localVault';
import { withSpaceLock } from '../utils/spaceLock';
import { Sha256 } from '../utils/sha256';
import type { Manifest } from '../types/contracts';

export function shareManifest(source: Manifest): Manifest {
  if (source.pending_pins?.length) throw new Error('仍有待处理的锚点草稿，请先处理后再分享');
  const {base_pins: _base, base_title: _title, base_camera: _camera, pending_pins: _pending,
    snapshot_id: _snapshot, cached_assets: _cached, local_capture_id: _take, mobile_copy:mobile, ...m} = source;
  return {
    ...m, id: m.id.split('~').pop()!, revision: 0,
    ...(mobile ? {model_sha256:mobile.sha256,reconstruction:{...m.reconstruction,splat_count:mobile.count}} : {}),
    location: m.location?.name ? {name: m.location.name, lat: null, lng: null} : null,
    assets: {...m.assets, raw_video: null},
  };
}

export async function shareSpace(id: string): Promise<void> {
  if (!FS.cacheDirectory) throw new Error('无法创建临时分享文件');
  const uri = FS.cacheDirectory + 'KeepSpace-' + Date.now() + '.zip';
  // Android may deliver the chooser result before the receiver opens the URI.
  // Purge only older exports from this app on the next share.
  for (const name of await FS.readDirectoryAsync(FS.cacheDirectory)) {
    const match = /^KeepSpace-(\d{13})\.zip$/.exec(name);
    if (match && Date.now() - Number(match[1]) > 86400000)
      await FS.deleteAsync(FS.cacheDirectory + name, {idempotent:true}).catch(() => undefined);
  }
  try {
    await withSpaceLock(id, async () => {
      const source = await readManifest(id);
      if (!source) throw new Error('请先下载此空间');
      const m = shareManifest(source);
      const files = new Set([m.assets.splat, m.assets.cover, m.assets.ambient_audio, ...m.pins.flatMap(p => p.photos)]);
      const entries = [];
      let total = 0;
      for (const rel of files) {
        if (!rel) continue;
        const key = (['splat', 'cover', 'ambient_audio'] as const).find(k => source.assets[k] === rel);
        const file = spaceFileUri(id, (key && source.cached_assets?.[key]) || rel);
        const size = await fileSize(file);
        if (!size) throw new Error('空间缓存不完整，请先重新下载模型和附件');
        total += size;
        entries.push({file, rel, size});
      }
      if (total > 2 ** 31 || (await FS.getFreeDiskStorageAsync()) < total + 16777216)
        throw new Error('空间过大或可用存储不足');
      const target = new File(uri);
      target.create();
      const out = target.open();
      try {
        const zip = new Zip((error, bytes) => {
          if (error) throw error;
          out.writeBytes(bytes);
        });
        const manifest = new ZipPassThrough(m.id + '/manifest.json');
        zip.add(manifest);
        manifest.push(strToU8(JSON.stringify(m, null, 2)), true);
        for (const {file, rel, size} of entries) {
          const entry = new ZipPassThrough(m.id + '/' + rel);
          zip.add(entry);
          const input = new File(file).open();
          const digest = rel === m.assets.splat && m.model_sha256 ? new Sha256() : null;
          try {
            let remaining = size;
            while (remaining > 0) {
              const buf = input.readBytes(Math.min(512 * 1024, remaining));
              if (!buf.length) throw new Error('读取空间文件失败');
              remaining -= buf.length;
              digest?.update(buf);
              entry.push(buf, remaining === 0);
              await new Promise<void>(resolve => setTimeout(resolve, 0));
            }
            if (digest && digest.digestHex() !== m.model_sha256) {
              throw new Error('模型校验未通过，已停止分享。请从原片或备份重新生成。');
            }
          } finally { input.close(); }
        }
        zip.end();
      } finally { out.close(); }
    });
    await shareAsync(uri, {mimeType: 'application/zip', dialogTitle: '分享空间副本'});
  } catch (error) {
    await FS.deleteAsync(uri, {idempotent: true}).catch(() => undefined);
    throw error;
  }
}
