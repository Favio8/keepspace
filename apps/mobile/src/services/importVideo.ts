/** Import a single video with the system picker. Never request access to the entire media library. */
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import { deleteSetting, getSetting, setSetting } from '../storage/database';
import type { UploadTask } from '../types/local';
import { enqueueCapture } from './uploadQueue';

const PENDING_IMPORT = 'pending-video-picker';
let busy = false;

function fileName(asset: ImagePicker.ImagePickerAsset): string {
  const type = asset.mimeType?.toLowerCase();
  // Expo's Android picker gives every cached video an .mp4 suffix, including QuickTime.
  // Match the selected file's type first to keep upload, backup and sharing consistent.
  if (type === 'video/quicktime' || /\.mov$/i.test(asset.fileName ?? '')) return 'capture.mov';
  if (type === 'video/mp4' || type === 'video/x-m4v' || /\.(mp4|m4v)$/i.test(asset.fileName ?? '')) return 'capture.mp4';
  if ((!type || type === 'application/octet-stream') && !asset.fileName && /\.(mp4|mov)$/i.test(asset.uri)) {
    return /\.mov$/i.test(asset.uri) ? 'capture.mov' : 'capture.mp4';
  }
  throw new Error('请选择 MP4 或 MOV 视频');
}

async function savePicked(result: ImagePicker.ImagePickerResult | ImagePicker.ImagePickerErrorResult | null): Promise<UploadTask | null> {
  if (!result) return null;
  if ('code' in result) throw new Error('未能读取所选的视频，请重新选择');
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (!asset || (asset.type && asset.type !== 'video')) throw new Error('请选择一段视频');
  return enqueueCapture({
    sourceUri: asset.uri,
    filename: fileName(asset),
    imported: true,
    durationSec: (asset.duration ?? 0) / 1000,
    extractAudio: true,
  });
}

export async function importVideo(): Promise<UploadTask | null> {
  if (busy) return null;
  busy = true;
  try {
    if (Platform.OS === 'android') await setSetting(PENDING_IMPORT, String(Date.now()));
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      allowsEditing: false,
      allowsMultipleSelection: false,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
      videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
    });
    return await savePicked(result);
  } finally {
    if (Platform.OS === 'android') await deleteSetting(PENDING_IMPORT).catch(() => undefined);
    busy = false;
  }
}

/** Android can destroy the Activity while its system picker is open. Ignore unrelated photo results. */
export async function recoverPendingVideoImport(): Promise<UploadTask | null> {
  if (Platform.OS !== 'android' || busy) return null;
  busy = true;
  try {
    const stamp = Number(await getSetting(PENDING_IMPORT));
    if (!stamp || Date.now() - stamp > 24 * 3600 * 1000) return null;
    // SDK 52 declares an array while some native builds supply a single result or null.
    const pending = await ImagePicker.getPendingResultAsync();
    const entries = Array.isArray(pending) ? pending : [pending];
    const video = entries.find(entry => entry && 'assets' in entry && entry.assets?.[0]?.type === 'video');
    return await savePicked(video ?? entries[0] ?? null);
  } finally {
    await deleteSetting(PENDING_IMPORT).catch(() => undefined);
    busy = false;
  }
}
