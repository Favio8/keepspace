/**
 * Niantic SPZ loader (gzipped, quantized Gaussians), versions 2 and 3.
 * Decompression uses fflate (pure JS) so it never depends on WASM or DecompressionStream.
 * Coordinates are taken as stored (no RUB→RDF flip), matching what the KeepSpace Worker writes;
 * SH coefficients are kept in that same frame. For shDegree ≥ 1 the degree-1 bands (first 9 SH
 * bytes per splat) are kept for view-dependent color; degree 2/3 bands are skipped.
 * SPZ：gzip 压缩的量化高斯格式（v2/v3），纯 JS 解压，零 WASM 依赖。
 */
import { gunzipSync } from "fflate";
import {
  allocSplatData,
  clamp01,
  compactDeadSplats,
  computeBounds,
  normalizeQuat,
  SH_C0,
  SH1_BYTES,
  type SplatData,
} from "./splatData";

const SPZ_MAGIC = 0x5053474e; // "NGSP"
const COLOR_SCALE = 0.15;
/** Header flag bit 0: splats were trained with antialiasing (Mip-Splatting style 2D filter). */
export const SPZ_FLAG_ANTIALIASED = 0x1;

/**
 * Every quantized SPZ byte maps to a fixed value, so decode via 256-entry tables instead of
 * 3 × Math.exp + 3 × color transforms per splat (≈ 6M transcendental calls for 1M splats).
 */
const SCALE_LUT = new Float32Array(256);
const COLOR_LUT = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  SCALE_LUT[b] = Math.exp(b / 16 - 10);
  COLOR_LUT[b] = Math.round(clamp01(0.5 + SH_C0 * ((b / 255 - 0.5) / COLOR_SCALE)) * 255);
}

function shDim(degree: number): number {
  return degree === 1 ? 3 : degree === 2 ? 8 : degree === 3 ? 15 : 0;
}

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function loadSpz(buffer: ArrayBuffer | Uint8Array): SplatData {
  const input = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const raw = isGzip(input) ? gunzipSync(input) : input;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.byteLength < 16 || view.getUint32(0, true) !== SPZ_MAGIC) throw new Error("Not an SPZ file (bad magic)");
  const version = view.getUint32(4, true);
  const n = view.getUint32(8, true);
  const shDegree = view.getUint8(12);
  const fractionalBits = view.getUint8(13);
  const flags = view.getUint8(14);
  if (version < 2 || version > 3) throw new Error(`Unsupported SPZ version ${version}`);
  if (shDegree > 3) throw new Error(`Invalid SPZ shDegree ${shDegree} (expected 0..3)`);
  if (fractionalBits > 24) throw new Error(`Invalid SPZ fractionalBits ${fractionalBits}`);

  const posBytes = n * 9;
  const rotBytes = n * (version === 3 ? 4 : 3);
  let o = 16;
  const posOff = o; o += posBytes;
  const alphaOff = o; o += n;
  const colorOff = o; o += n * 3;
  const scaleOff = o; o += n * 3;
  const rotOff = o; o += rotBytes;
  const shOff = o;
  const shStride = shDim(shDegree) * 3;
  o += n * shStride;
  if (o > raw.byteLength) throw new Error(`SPZ truncated: need ${o} bytes, have ${raw.byteLength}`);

  const out = allocSplatData(n);
  const { centers, scales, rotations, colors } = out;
  if (shDegree >= 1) {
    // Keep only the degree-1 bands (first 9 bytes per splat); degree 2/3 bands are dropped.
    const sh1 = new Uint8Array(n * SH1_BYTES);
    if (shStride === SH1_BYTES) sh1.set(raw.subarray(shOff, shOff + n * SH1_BYTES));
    else for (let i = 0; i < n; i++) sh1.set(raw.subarray(shOff + i * shStride, shOff + i * shStride + SH1_BYTES), i * SH1_BYTES);
    out.sh1 = sh1;
  }
  const posScale = 1 / (1 << fractionalBits);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) {
      const b = posOff + (i * 3 + a) * 3;
      let v = raw[b]! | (raw[b + 1]! << 8) | (raw[b + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff; // sign-extend 24-bit
      centers[i * 3 + a] = v * posScale;
      scales[i * 3 + a] = SCALE_LUT[raw[scaleOff + i * 3 + a]!]!;
      colors[i * 4 + a] = COLOR_LUT[raw[colorOff + i * 3 + a]!]!;
    }
    colors[i * 4 + 3] = raw[alphaOff + i]!;
    decodeRotation(raw, rotOff, i, version, rotations);
    normalizeQuat(rotations, i);
  }
  const live = compactDeadSplats(out);
  return { ...live, bounds: computeBounds(live.centers, live.count), antialiased: (flags & SPZ_FLAG_ANTIALIASED) !== 0 };
}

const qTmp = new Float64Array(4);

/** Writes (w, x, y, z) into rotations[i*4..]. SPZ stores (x, y, z[, w]). */
function decodeRotation(raw: Uint8Array, rotOff: number, i: number, version: number, rot: Float32Array): void {
  const q = qTmp; // x y z w
  q.fill(0);
  if (version === 3) {
    // "smallest three": 2-bit index of largest component, 3 × (9-bit magnitude + sign bit)
    const b = rotOff + i * 4;
    let comp = (raw[b]! | (raw[b + 1]! << 8) | (raw[b + 2]! << 16) | (raw[b + 3]! << 24)) >>> 0;
    const largest = comp >>> 30;
    const mask = (1 << 9) - 1;
    let sumSq = 0;
    for (let k = 3; k >= 0; k--) {
      if (k === largest) continue;
      const mag = comp & mask;
      const neg = (comp >>> 9) & 1;
      comp >>>= 10;
      const v = Math.SQRT1_2 * (mag / mask);
      q[k] = neg ? -v : v;
      sumSq += v * v;
    }
    q[largest] = Math.sqrt(Math.max(0, 1 - sumSq));
  } else {
    const b = rotOff + i * 3;
    const x = raw[b]! / 127.5 - 1;
    const y = raw[b + 1]! / 127.5 - 1;
    const z = raw[b + 2]! / 127.5 - 1;
    q[0] = x; q[1] = y; q[2] = z;
    q[3] = Math.sqrt(Math.max(0, 1 - x * x - y * y - z * z));
  }
  rot[i * 4] = q[3]!;
  rot[i * 4 + 1] = q[0]!;
  rot[i * 4 + 2] = q[1]!;
  rot[i * 4 + 3] = q[2]!;
}
