import type { DecodeBudget } from "./splatData";
/**
 * Niantic SPZ loader (gzipped, quantized Gaussians), versions 2 and 3.
 * Decompression uses fflate streaming `Gunzip` with a strict uncompressed-size cap (512 MiB)
 * to defend against zip bombs without WASM or DecompressionStream dependencies.
 * SPZ：gzip 压缩的量化高斯格式（v2/v3），纯 JS 流式解压 + 512 MiB 解压上限防炸弹。
 */
import { Gunzip } from "fflate";
import {
  allocSplatData,
  compactDeadSplats,
  computeBounds,
  MAX_SPLAT_COUNT,
  normalizeQuat,
  sampledRow,
  shBytesPerSplat,
  type ShDegree,
  type SplatData,
} from "./splatData";

const SPZ_MAGIC = 0x5053474e; // "NGSP"
/** Header flag bit 0: splats were trained with antialiasing (Mip-Splatting style 2D filter). */
export const SPZ_FLAG_ANTIALIASED = 0x1;
/** Maximum allowed uncompressed SPZ payload (512 MiB) to guard against gzip zip bombs. */
export const MAX_SPZ_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const GUNZIP_FEED_CHUNK = 16 * 1024; // 16 KiB feed slices (~16 MiB worst-case single-push expansion before 512 MiB guard)

const SCALE_LUT = new Float32Array(256);
for (let b = 0; b < 256; b++) SCALE_LUT[b] = Math.exp(b / 16 - 10);

export function isGzip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 8;
}

/** SPZ stores one plane per attribute. Sample the same source rows in every
 * plane as gzip emits them. Peak storage excludes the full decompressed scene
 * and the concatenation copy, even when a row straddles two output chunks. */
export function compactSpz(input: Uint8Array, budget: DecodeBudget): Uint8Array {
  const header = new Uint8Array(16);
  const view = new DataView(header.buffer);
  let output = new Uint8Array(0);
  let offset = 0,
    expected = 16,
    count = 0,
    retained = 0;
  const planes: { start: number; width: number; dest: number; take: number; row: number }[] = [];
  const unpack = new Gunzip((chunk) => {
    const end = offset + chunk.length;
    if (offset < 16) {
      header.set(chunk.subarray(0, 16 - offset), offset);
      if (end >= 16) {
        const version = view.getUint32(4, true);
        count = view.getUint32(8, true);
        const degree = header[12]!;
        if (
          view.getUint32(0, true) !== SPZ_MAGIC ||
          (version !== 2 && version !== 3) ||
          count === 0 ||
          count > MAX_SPLAT_COUNT ||
          degree > 3 ||
          header[13]! > 24
        ) {
          throw new Error("Invalid SPZ header");
        }
        retained = Math.min(count, budget.maxPoints);
        const retainedDegree = Math.min(degree, budget.maxDegree);
        let dest = 16;
        for (const width of [9, 1, 3, 3, version === 3 ? 4 : 3, shBytesPerSplat(degree)]) {
          const take = planes.length === 5 ? shBytesPerSplat(retainedDegree) : width;
          planes.push({ start: expected, width, dest, take, row: 0 });
          expected += width * count;
          dest += take * retained;
        }
        if (expected > MAX_SPZ_UNCOMPRESSED_BYTES) throw new Error("SPZ exceeds decoder limit");
        view.setUint32(8, retained, true);
        header[12] = retainedDegree;
        output = new Uint8Array(dest);
        output.set(header);
      }
    }
    if (end > expected) throw new Error("Unexpected SPZ trailing bytes");
    for (const plane of planes) {
      if (!plane.take || plane.start >= end || plane.row === retained) continue;
      if (retained === count && plane.take === plane.width) {
        const a = Math.max(offset, plane.start),
          b = Math.min(end, plane.start + plane.width * count);
        if (b > a) output.set(chunk.subarray(a - offset, b - offset), plane.dest + a - plane.start);
        if (b === plane.start + plane.width * count) plane.row = count;
        continue;
      }
      while (plane.row < retained) {
        const start = plane.start + sampledRow(plane.row, count, retained) * plane.width;
        if (start >= end) break;
        const last = Math.min(start + plane.take, end);
        for (let src = Math.max(offset, start); src < last; src++)
          output[plane.dest + plane.row * plane.take + src - start] = chunk[src - offset]!;
        if (last < start + plane.take) break;
        plane.row++;
      }
    }
    offset = end;
  });
  for (let start = 0; start < input.length; start += GUNZIP_FEED_CHUNK) {
    const end = Math.min(input.length, start + GUNZIP_FEED_CHUNK);
    unpack.push(input.subarray(start, end), end === input.length);
  }
  if (offset !== expected || !output.length) throw new Error("Incomplete SPZ payload");
  return output;
}

/** Streams gzip decompression with a hard output byte limit (protects against zip bombs). */
function safeGunzip(input: Uint8Array, maxBytes = MAX_SPZ_UNCOMPRESSED_BYTES): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  const gunzip = new Gunzip((chunk) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      overflow = true;
      throw new Error(`SPZ uncompressed size exceeds safety limit (${Math.round(maxBytes / (1024 * 1024))} MiB)`);
    }
    chunks.push(chunk);
  });
  for (let off = 0; off < input.byteLength; off += GUNZIP_FEED_CHUNK) {
    const end = Math.min(input.byteLength, off + GUNZIP_FEED_CHUNK);
    gunzip.push(input.subarray(off, end), end === input.byteLength);
    if (overflow) throw new Error(`SPZ uncompressed size exceeds safety limit (${Math.round(maxBytes / (1024 * 1024))} MiB)`);
  }
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function loadSpz(buffer: ArrayBuffer | Uint8Array, budget?: DecodeBudget): SplatData {
  const input = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const raw = isGzip(input) ? (budget ? compactSpz(input,budget) : safeGunzip(input)) : input;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.byteLength < 16 || view.getUint32(0, true) !== SPZ_MAGIC) throw new Error("Not an SPZ file (bad magic)");
  const version = view.getUint32(4, true);
  const n = view.getUint32(8, true);
  const shDegree = view.getUint8(12);
  const fractionalBits = view.getUint8(13);
  const flags = view.getUint8(14);
  if (version < 2 || version > 3) throw new Error(`Unsupported SPZ version ${version}`);
  if (n > MAX_SPLAT_COUNT) throw new Error(`SPZ splat count ${n} exceeds safety limit (${MAX_SPLAT_COUNT})`);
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
  const shStride = shBytesPerSplat(shDegree);
  o += n * shStride;
  if (o > raw.byteLength) throw new Error(`SPZ truncated: need ${o} bytes, have ${raw.byteLength}`);

  const count = Math.min(n, budget?.maxPoints ?? n);
  const out = allocSplatData(count);
  const { centers, scales, rotations, colors } = out;
  out.shDegree = Math.min(shDegree, budget?.maxDegree ?? 3) as ShDegree;
  const keepStride = shBytesPerSplat(out.shDegree);
  if (keepStride > 0) out.sh = new Uint8Array(count * keepStride);
  const posScale = 1 / (1 << fractionalBits);
  for (let i = 0; i < count; i++) {
    const src = sampledRow(i, n, count);
    if (out.sh) {
      const from = shOff + src * shStride;
      for (let j = 0; j < keepStride; j++) out.sh[i * keepStride + j] = raw[from + j]!;
    }
    for (let a = 0; a < 3; a++) {
      const b = posOff + (src * 3 + a) * 3;
      let v = raw[b]! | (raw[b + 1]! << 8) | (raw[b + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff; // sign-extend 24-bit
      centers[i * 3 + a] = v * posScale;
      scales[i * 3 + a] = SCALE_LUT[raw[scaleOff + src * 3 + a]!]!;
      colors[i * 4 + a] = raw[colorOff + src * 3 + a]!;
    }
    colors[i * 4 + 3] = raw[alphaOff + src]!;
    decodeRotation(raw, rotOff + (src - i) * (version === 3 ? 4 : 3), i, version, rotations);
    normalizeQuat(rotations, i);
  }
  const live = compactDeadSplats(out);
  return { ...live, bounds: computeBounds(live.centers, live.count), antialiased: (flags & SPZ_FLAG_ANTIALIASED) !== 0 };
}

const qTmp = new Float64Array(4);

/** Writes (w, x, y, z) into rotations[i*4..]. SPZ stores (x, y, z[, w]). */
function decodeRotation(raw: Uint8Array, rotOff: number, i: number, version: number, rot: Float32Array): void {
  const q = qTmp;
  q.fill(0);
  if (version === 3) {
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
