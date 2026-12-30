import { deviceBudget, type DecodeBudget } from "./splatData";
/**
 * Splat source resolution: URL (with download progress), inline base64 (direct LUT decode,
 * zero `atob()` string peak) or raw bytes, format sniffing (with sample-row `.splat` validation),
 * and off-thread decode via inline Web Worker (transparent main-thread fallback).
 * 统一的模型加载入口：零 peak 查表 base64 解码、流式下载、严格格式嗅探、内联 Worker 后台解码。
 */
import type { SplatFormat } from "../../bridge/protocol";
import DecodeWorker from "./decodeWorker?worker&inline";
import type { DecodeRequest, DecodeResponse } from "./decodeWorker";
import { loadPly } from "./plyLoader";
import { loadSplatFile } from "./splatLoader";
import type { SplatData } from "./splatData";
import { isGzip, loadSpz } from "./spzLoader";

export const SUPPORTED_FORMATS: SplatFormat[] = ["ply", "spz", "splat"];

/** Payloads at or above this byte size decode off the main thread in the inline DecodeWorker. */
const WORKER_DECODE_THRESHOLD = 128 * 1024;
const WORKER_START_TIMEOUT_MS = 1800;
const WORKER_DECODE_TIMEOUT_MS = 23000;
export const inputLimit = (): number => deviceBudget() ? 32 * 1024 * 1024 : Infinity;
const budgetError = (): Error => new Error("模型超过手机内存预算，请重新下载手机副本");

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

// 256-entry ASCII → 6-bit value lookup table (-1 = invalid, -2 = whitespace, -3 = '=')
const B64_LUT = new Int8Array(256).fill(-1);
{
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < 64; i++) B64_LUT[alphabet.charCodeAt(i)] = i;
  // Support URL-safe base64 aliases too
  B64_LUT[45] = 62; // '-'
  B64_LUT[95] = 63; // '_'
  B64_LUT[61] = -3; // '='
  B64_LUT[9] = B64_LUT[10] = B64_LUT[13] = B64_LUT[32] = -2;
}

/**
 * Decodes a clean (whitespace-free) base64 string whose length is a multiple of 4 directly
 * into `out` starting at `offset`, without allocating an intermediate `atob()` binary string.
 * Returns the new write offset.
 */
export function decodeBase64QuantumInto(clean: string, out: Uint8Array, offset: number): number {
  const len = clean.length;
  let o = offset;
  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 256 ? B64_LUT[c0]! : -1;
    const v1 = c1 < 256 ? B64_LUT[c1]! : -1;
    const v2 = c2 < 256 ? B64_LUT[c2]! : -1;
    const v3 = c3 < 256 ? B64_LUT[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 === -1 || v2 === -2 || v3 === -1 || v3 === -2) {
      throw new Error("Invalid base64 character");
    }
    if (v2 === -3) {
      if (v3 !== -3) throw new Error("Invalid base64 padding");
      out[o++] = (v0 << 2) | (v1 >>> 4);
    } else if (v3 === -3) {
      out[o++] = (v0 << 2) | (v1 >>> 4);
      out[o++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    } else {
      out[o++] = (v0 << 2) | (v1 >>> 4);
      out[o++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
      out[o++] = ((v2 & 0x03) << 6) | v3;
    }
  }
  return o;
}

/** Direct LUT base64 → Uint8Array without `atob()` intermediate binary string peak RAM. */
export function base64ToBytes(b64: string): Uint8Array {
  let clean = b64.startsWith("data:") ? b64.slice(b64.indexOf(",") + 1) : b64;
  if (/\s/.test(clean)) clean = clean.replace(/\s+/g, "");
  const rem = clean.length & 3;
  if (rem === 1) throw new Error("Invalid base64 length");
  if (rem === 2) clean += "==";
  else if (rem === 3) clean += "=";
  if (clean.length === 0) return new Uint8Array(0);
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((clean.length >> 2) * 3 - pad);
  decodeBase64QuantumInto(clean, out, 0);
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

/**
 * Validates sample 32-byte rows before accepting size-only `.splat` detection, preventing
 * arbitrary 32-byte-aligned non-splat blobs (e.g. HTML/JSON error pages) from decoding as junk.
 */
function looksLikeSplat(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.byteLength % 32 !== 0) return false;
  const rows = bytes.byteLength / 32;
  const samples = Math.min(rows, 16);
  const step = Math.max(1, Math.floor(rows / samples));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let nonZeroQuat = 0;
  for (let s = 0; s < samples; s++) {
    const o = Math.min(rows - 1, s * step) * 32;
    const x = dv.getFloat32(o, true);
    const y = dv.getFloat32(o + 4, true);
    const z = dv.getFloat32(o + 8, true);
    const sx = dv.getFloat32(o + 12, true);
    const sy = dv.getFloat32(o + 16, true);
    const sz = dv.getFloat32(o + 20, true);
    if (
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
      || Math.abs(x) > 1e6 || Math.abs(y) > 1e6 || Math.abs(z) > 1e6
      || !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)
      || sx < 0 || sy < 0 || sz < 0 || sx > 1e5 || sy > 1e5 || sz > 1e5
    ) {
      return false;
    }
    const q0 = bytes[o + 28]! - 128;
    const q1 = bytes[o + 29]! - 128;
    const q2 = bytes[o + 30]! - 128;
    const q3 = bytes[o + 31]! - 128;
    if (q0 * q0 + q1 * q1 + q2 * q2 + q3 * q3 > 0) nonZeroQuat++;
  }
  return nonZeroQuat > 0;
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
    const limit = inputLimit();
    xhr.onprogress = (e) => {
      if (e.loaded > limit || (e.lengthComputable && e.total > limit)) {
        cleanup();
        reject(budgetError());
        xhr.abort();
        return;
      }
      onProgress?.(e.loaded, e.lengthComputable ? e.total : null);
    };
    xhr.onload = () => {
      cleanup();
      if ((xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) && xhr.response instanceof ArrayBuffer) {
        if (xhr.response.byteLength > limit) reject(budgetError());
        else resolve(xhr.response);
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

/**
 * fetch() with streaming progress:
 * - Known Content-Length: writes directly into one pre-sized buffer (no double peak).
 * - Unknown Content-Length: collects chunks in an array and performs a single concat at end.
 */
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
    void err;
    return xhrArrayBuffer(url, onProgress, signal);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} while fetching ${url}`);
  const lenHeader = res.headers.get("content-length");
  const total = lenHeader && Number(lenHeader) > 0 ? Number(lenHeader) : null;
  const limit = inputLimit();
  if (total !== null && total > limit) {
    await res.body?.cancel();
    throw budgetError();
  }
  if (!res.body || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();

  if (total !== null) {
    let out = new Uint8Array(total);
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (loaded + value.byteLength > limit) { await reader.cancel(); throw budgetError(); }
      if (loaded + value.byteLength > out.byteLength) {
        const grown = new Uint8Array(Math.min(limit, Math.max(out.byteLength * 2, loaded + value.byteLength)));
        grown.set(out.subarray(0, loaded));
        out = grown;
      }
      out.set(value, loaded);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    return loaded === out.byteLength ? out.buffer : out.buffer.slice(0, loaded);
  }

  // Unknown length: collect chunks first, then do one exact-sized concat (zero 2× growth churn).
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > limit) { await reader.cancel(); throw budgetError(); }
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, null);
  }
  if (chunks.length === 1 && chunks[0]!.byteOffset === 0 && chunks[0]!.byteLength === chunks[0]!.buffer.byteLength) {
    return chunks[0]!.buffer as ArrayBuffer;
  }
  const out = new Uint8Array(loaded);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out.buffer;
}

/** Exact-size ArrayBuffer for `bytes`; zero-copy when the view already spans its buffer. */
function ownBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function decodeSync(format: SplatFormat, bytes: Uint8Array, budget: DecodeBudget | undefined = deviceBudget()): SplatData {
  return format === "ply" ? loadPly(bytes, budget) : format === "spz" ? loadSpz(bytes, budget) : loadSplatFile(ownBuffer(bytes), budget);
}

let decodeSeq = 0;
let decodeWorkerBlocked = false;

/** Decodes off the main thread in an inline Web Worker; falls back synchronously if unavailable. */
async function decodeAsync(format: SplatFormat, bytes: Uint8Array, signal?: AbortSignal): Promise<SplatData> {
  throwIfAborted(signal);
  if (decodeWorkerBlocked || bytes.byteLength < WORKER_DECODE_THRESHOLD || typeof Worker === "undefined") {
    return decodeSync(format, bytes);
  }
  let worker: Worker;
  try {
    worker = new DecodeWorker();
    if (typeof worker.postMessage !== "function") {
      worker.terminate?.();
      decodeWorkerBlocked = true;
      return decodeSync(format, bytes);
    }
  } catch {
    decodeWorkerBlocked = true;
    return decodeSync(format, bytes);
  }

  const id = ++decodeSeq;

  return new Promise<SplatData>((resolve, reject) => {
    let ready = false;
    let settled = false;
    // No bytes have left this thread until the ready handshake. If a WebView
    // silently blocks a Blob worker, keep most of the host's 30s budget for decode.
    let timeout = setTimeout(() => fallbackSync(), WORKER_START_TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    };
    const fallbackSync = (): void => {
      if (settled) return;
      settled = true;
      decodeWorkerBlocked = true;
      cleanup();
      try {
        resolve(decodeSync(format, bytes));
      } catch (err) {
        reject(err);
      }
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new LoadAbortedError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (e: MessageEvent<DecodeResponse>) => {
      if (settled) return;
      const msg = e.data;
      if (msg && "type" in msg && msg.type === "ready") {
        if (ready) return;
        ready = true;
        clearTimeout(timeout);
        timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("模型解码超时，请重试"));
        }, WORKER_DECODE_TIMEOUT_MS);
        try {
          const buffer = ownBuffer(bytes);
          const req: DecodeRequest = { id, format, buffer, budget: deviceBudget() };
          worker.postMessage(req, [buffer]);
        } catch {
          fallbackSync();
        }
        return;
      }
      if (msg && "id" in msg && msg.id === id) {
        settled = true;
        cleanup();
        if (msg.ok) resolve(msg.data);
        else reject(new Error(msg.error));
      }
    };
    worker.onerror = worker.onmessageerror = () => {
      if (settled) return;
      if (!ready) {
        // Worker failed / CSP-blocked before `"ready"`: buffer was NOT transferred/neutered.
        fallbackSync();
        return;
      }
      settled = true;
      cleanup();
      reject(new Error("Decode worker failed"));
    };
  });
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
    if (source.base64.length > Math.ceil(inputLimit()/3)*4+256) throw budgetError();
    bytes = base64ToBytes(source.base64);
    onProgress?.(bytes.byteLength, bytes.byteLength);
  } else if (source.url) {
    bytes = new Uint8Array(await fetchArrayBuffer(source.url, onProgress, signal));
  } else {
    throw new Error("No splat source (url, base64 or bytes) provided");
  }
  throwIfAborted(signal);
  const totalBytes = bytes.byteLength;
  if (totalBytes > inputLimit()) throw budgetError();
  const head = bytes.subarray(0, Math.min(16, totalBytes));
  const byExt = source.url ? formatFromUrl(source.url) : null;
  const bySize: SplatFormat | null = looksLikeSplat(bytes) ? "splat" : null;
  const declared = source.format ?? byExt;
  // The first bytes of a raw .splat are an arbitrary float, occasionally even
  // a gzip signature. Honour explicit raw format only after checking actual rows.
  const format = declared === "splat" && bySize ? "splat" : sniffFormat(head) ?? declared ?? bySize;
  if (!format) throw new Error("Unrecognized splat format (expected .ply, .spz or .splat)");
  const data = await decodeAsync(format, bytes, signal);
  throwIfAborted(signal);
  if (data.count === 0) throw new Error("Splat file contains zero Gaussians");
  return { data, format, bytes: totalBytes };
}
