/**
 * Materialises the embedded single-file viewer onto disk so the WebView loads it from a
 * `file://` origin. A file origin (plus allowFileAccessFromFileURLs) lets the viewer read
 * `vault/{id}/scene.*` via XHR fully offline, which an inline `source={{ html }}` cannot.
 *
 * The HTML itself comes from `assets/viewer/embeddedViewerHtml.ts` (fallback today; the
 * Phase 2 sync script replaces it with the packages/viewer dist-embed bundle).
 */
import * as FileSystem from 'expo-file-system';

import {
  EMBEDDED_VIEWER_HTML,
  EMBEDDED_VIEWER_IS_FALLBACK,
  EMBEDDED_VIEWER_VERSION,
} from '../../assets/viewer/embeddedViewerHtml';

const VIEWER_DIR = `${FileSystem.documentDirectory ?? 'file:///'}viewer/`;
const VIEWER_FILE = `${VIEWER_DIR}embed.html`;
const VERSION_FILE = `${VIEWER_DIR}version.txt`;

export const viewerIsFallback = EMBEDDED_VIEWER_IS_FALLBACK;
export const viewerVersion = EMBEDDED_VIEWER_VERSION;

/** Cheap content fingerprint so a new bundle is rewritten even if the version string is reused. */
function fingerprint(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 97) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `${EMBEDDED_VIEWER_VERSION}:${text.length}:${h.toString(16)}`;
}

let ready: Promise<string> | null = null;

/** Returns the `file://.../viewer/embed.html?embed=1` URI, writing the HTML only when it changed. */
export function ensureOfflineViewer(): Promise<string> {
  if (!ready) {
    ready = (async () => {
      const want = fingerprint(EMBEDDED_VIEWER_HTML);
      const dirInfo = await FileSystem.getInfoAsync(VIEWER_DIR);
      if (!dirInfo.exists) await FileSystem.makeDirectoryAsync(VIEWER_DIR, { intermediates: true });
      let have = '';
      try {
        have = await FileSystem.readAsStringAsync(VERSION_FILE);
      } catch {
        have = '';
      }
      const fileInfo = await FileSystem.getInfoAsync(VIEWER_FILE);
      if (have !== want || !fileInfo.exists) {
        await FileSystem.writeAsStringAsync(VIEWER_FILE, EMBEDDED_VIEWER_HTML);
        await FileSystem.writeAsStringAsync(VERSION_FILE, want);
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
