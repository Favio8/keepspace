/**
 * Materialises the embedded single-file viewer onto disk so the WebView loads it from a
 * `file://` origin. A file origin (plus allowFileAccessFromFileURLs) lets the viewer read
 * `vault/{id}/scene.*` via XHR fully offline, which an inline `source={{ html }}` cannot.
 *
 * The HTML is bundled as a static asset (`assets/viewer/embed.html`) resolved lazily via
 * `expo-asset` so it never sits in the Hermes JS heap; `embeddedViewerMeta.ts` carries only the
 * tiny version + SHA-256 metadata used to detect bundle updates.
 */
import { Asset } from 'expo-asset';
import * as FileSystem from 'expo-file-system';

import {
  EMBEDDED_VIEWER_BYTES,
  EMBEDDED_VIEWER_IS_FALLBACK,
  EMBEDDED_VIEWER_SHA256,
  EMBEDDED_VIEWER_VERSION,
} from '../../assets/viewer/embeddedViewerMeta';

const VIEWER_DIR = `${FileSystem.documentDirectory ?? 'file:///'}viewer/`;
const VIEWER_FILE = `${VIEWER_DIR}embed.html`;
const VIEWER_TMP = `${VIEWER_DIR}embed.html.tmp`;
const VERSION_FILE = `${VIEWER_DIR}version.txt`;

export const viewerIsFallback = EMBEDDED_VIEWER_IS_FALLBACK;
export const viewerVersion = EMBEDDED_VIEWER_VERSION;

const VIEWER_STAMP = `${EMBEDDED_VIEWER_VERSION}:${EMBEDDED_VIEWER_SHA256}:${EMBEDDED_VIEWER_BYTES}`;

let ready: Promise<string> | null = null;

/** Returns the `file://.../viewer/embed.html?embed=1` URI, copying the asset only when changed. */
export function ensureOfflineViewer(): Promise<string> {
  if (!ready) {
    ready = (async () => {
      const dirInfo = await FileSystem.getInfoAsync(VIEWER_DIR);
      if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(VIEWER_DIR, { intermediates: true });
      let have = '';
      try {
        have = await FileSystem.readAsStringAsync(VERSION_FILE);
      } catch {
        have = '';
      }
      const fileInfo = await FileSystem.getInfoAsync(VIEWER_FILE);
      if (have !== VIEWER_STAMP || !fileInfo.exists) {
        // Lazy require keeps asset resolution off the cold-start critical path until needed.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const moduleId = require('../../assets/viewer/embed.html') as number;
        const asset = Asset.fromModule(moduleId);
        await asset.downloadAsync();
        const src = asset.localUri ?? asset.uri;
        if (!src) throw new Error('无法解析离线 3D 查看器资源');
        await FileSystem.deleteAsync(VIEWER_TMP, { idempotent: true });
        await FileSystem.copyAsync({ from: src, to: VIEWER_TMP });
        try {
          await FileSystem.moveAsync({ from: VIEWER_TMP, to: VIEWER_FILE });
        } catch {
          await FileSystem.deleteAsync(VIEWER_FILE, { idempotent: true });
          await FileSystem.moveAsync({ from: VIEWER_TMP, to: VIEWER_FILE });
        }
        await FileSystem.writeAsStringAsync(VERSION_FILE, VIEWER_STAMP);
      }
      return `${VIEWER_FILE}?embed=1`;
    })().catch((e: unknown) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

export function viewerDirectory(): string {
  return VIEWER_DIR;
}
