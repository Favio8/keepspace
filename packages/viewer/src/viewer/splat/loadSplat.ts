/**
 * Splat source resolution: URL (with download progress), inline base64 or raw bytes (chunked
 * bridge stream), format sniffing, and dispatch to the matching decoder.
 * Every network path honours an AbortSignal so switching spaces cancels in-flight downloads.
 * 统一的模型加载入口：URL / base64 / 分片字节 → 格式识别 → 解码（支持 AbortSignal 取消）。
 */
import type { SplatFormat } from "../../bridge/protocol";
import { loadPly } from "./plyLoader";
import { loadSplatFile } from "./splatLoader";
import type { SplatData } from "./splatData";
import { isGzip, loadSpz } from "./spzLoader";

export const SUPPORTED_FORMATS: SplatFormat[] = ["ply", "spz", "splat"];

export interface SplatSource {
  url?: string;
  base64?: string;
  /** Already-decoded bytes (e.g. assembled by the chunked `__ksStream*` receiver). */
  bytes?: Uint8Array;
  format?: SplatFormat;
}

export type ProgressFn = (loaded: number, total: number | null) => void;

export class LoadAbortedError extends Error {
  constructor() {
    super("Splat load aborted");
    this.name = "AbortError";
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new LoadAbortedError();
}

export function base64ToBytes(b64: string): Uint8Array {
  let clean = b64.startsWith("data:") ? b64.slice(b64.indexOf(",") + 1) : b64;
  if (/\s/.test(clean)) clean = clean.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function formatFromUrl(url: string): SplatFormat | null {
  const path = url.split(/[?#]/)[0]?.toLowerCase() ?? "";
  if (path.endsWith(".ply")) return "ply";
  if (path.endsWith(".spz")) return "spz";
  if (path.endsWith(".splat")) return "splat";
  return null;
}

/** Magic-byte sniffing (ply / spz only; .splat has no magic). */
export function sniffFormat(bytes: Uint8Array): SplatFormat | null {
  if (bytes[0] === 0x70 && bytes[1] === 0x6c && bytes[2] === 0x79) return "ply"; // "ply"
  if (isGzip(bytes)) return "spz";
  if (bytes.length >= 4 && bytes[0] === 0x4e && bytes[1] === 0x47 && bytes[2] === 0x53 && bytes[3] === 0x50) {
    return "spz"; // uncompressed NGSP
  }
  return null;
}

/** XHR path: Chromium's fetch() rejects file:// URLs, but Android WebView XHR accepts them. */
export function xhrArrayBuffer(url: string, onProgress?: ProgressFn, signal?: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LoadAbortedError());
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = (): void => xhr.abort();
    const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
    xhr.open("GET", url, true);
    xhr.responseType = "arraybuffer";
    xhr.onprogress = (e) => onProgress?.(e.loaded, e.lengthComputable ? e.total : null);
    xhr.onload = () => {
      cleanup();
      // status 0 is success for file:// in WebViews
      if ((xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) && xhr.response instanceof ArrayBuffer) {
        resolve(xhr.response);
      } else reject(new Error(`HTTP ${xhr.status} while loading ${url}`));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error(`Network error while loading ${url}`));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new LoadAbortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.send();
  });
}

/** fetch() with streaming progress (pre-sized buffer when Content-Length is known) + XHR fallback. */
export async function fetchArrayBuffer(url: string, onProgress?: ProgressFn, signal?: AbortSignal): Promise<ArrayBuffer> {
  throwIfAborted(signal);
  if (/^(file|content):/i.test(url)) return xhrArrayBuffer(url, onProgress, signal);
  const init: RequestInit = { mode: "cors" };
  if (signal) init.signal = signal;
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (signal?.aborted) throw new LoadAbortedError();
    // Some WebViews refuse fetch() for custom schemes; retry once with XHR.
    void err;
    return xhrArrayBuffer(url, onProgress, signal);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} while fetching ${url}`);
  const lenHeader = res.headers.get("content-length");
  const total = lenHeader && Number(lenHeader) > 0 ? Number(lenHeader) : null;
  if (!res.body || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  // Write straight into one buffer when the size is known (no parts[] + concat double peak).
  let out = new Uint8Array(total ?? 1 << 20);
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > out.byteLength) {
      const grown = new Uint8Array(Math.max(out.byteLength * 2, loaded + value.byteLength));
      grown.set(out.subarray(0, loaded));
      out = grown;
    }
    out.set(value, loaded);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return loaded === out.byteLength ? out.buffer : out.buffer.slice(0, loaded);
}

/** Exact-size ArrayBuffer for `bytes`; zero-copy when the view already spans its buffer. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

export async function loadSplatSource(
  source: SplatSource,
  onProgress?: ProgressFn,
  signal?: AbortSignal,
): Promise<{ data: SplatData; format: SplatFormat; bytes: number }> {
  let bytes: Uint8Array;
  if (source.bytes) {
    bytes = source.bytes;
    onProgress?.(bytes.byteLength, bytes.byteLength);
  } else if (source.base64) {
    bytes = base64ToBytes(source.base64);
    onProgress?.(bytes.byteLength, bytes.byteLength);
  } else if (source.url) {
    bytes = new Uint8Array(await fetchArrayBuffer(source.url, onProgress, signal));
  } else {
    throw new Error("No splat source (url, base64 or bytes) provided");
  }
  throwIfAborted(signal);
  const head = bytes.subarray(0, Math.min(16, bytes.byteLength));
  const byExt = source.url ? formatFromUrl(source.url) : null;
  const bySize: SplatFormat | null = bytes.byteLength % 32 === 0 ? "splat" : null;
  const format = sniffFormat(head) ?? source.format ?? byExt ?? bySize;
  if (!format) throw new Error("Unrecognized splat format (expected .ply, .spz or .splat)");
  const data = format === "ply" ? loadPly(bytes) : format === "spz" ? loadSpz(bytes) : loadSplatFile(ownBuffer(bytes));
  if (data.count === 0) throw new Error("Splat file contains zero Gaussians");
  return { data, format, bytes: bytes.byteLength };
}
