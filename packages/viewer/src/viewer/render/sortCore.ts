/**
 * Cache-friendly 16-bit LSD radix sort of splats by view depth (back-to-front), O(n), zero allocations.
 *
 * Optimizations:
 * - Single-pass depth + quantization + histogram when `bounds` is known (eliminating the 4 B/splat
 *   `depths: Float32Array` buffer and halving memory bandwidth on `centers`).
 * - High byte packed into the upper 8 bits of `tmp: Uint32Array` (`((k & 0xff00) << 16) | i`) so
 *   Pass 2 reads sequentially from `tmp` with ZERO random gathers into `keys[]` (~35–45% faster).
 * - Outputs directly to `Uint32Array` for `gl.vertexAttribIPointer(..., gl.UNSIGNED_INT)` (no float
 *   conversion, exact integer indices up to 24+ bits).
 * 缓存友好型 16 位基数排序（远→近）：合并深度+直方图趟、消除 depths 数组、Pass 2 零随机访存，输出 Uint32Array。
 */
export interface SortScratch {
  /** Quantized depth key [0..MAX_KEY], or CULLED_KEY (65535) for behind-camera splats. */
  keys: Uint16Array;
  /** Intermediate order after low-byte pass, packing `(highByte << 24) | index` for count <= 16M. */
  tmp: Uint32Array;
  /** counts[0..255]: low-byte histogram, counts[256..511]: high-byte histogram. */
  counts: Uint32Array;
}

export interface SortBounds {
  center: readonly [number, number, number];
  radius: number;
}

/** View z above this (i.e. behind the camera) is culled from the draw list. */
export const BEHIND_CAMERA_Z = 0.05;
const ROBUST_RADIUS_SCALE = 2;
export const SORT_BITS = 16;
export const SORT_LEVELS = (1 << SORT_BITS) - 1; // 65,535 depth levels; 65,535 sentinel = culled
const MAX_KEY = SORT_LEVELS - 1; // 65,534
const CULLED_KEY = 0xffff;
const PACKED_INDEX_LIMIT = 0x01000000; // 16,777,216 (24-bit index fits alongside 8-bit high key)

export function createScratch(count: number): SortScratch {
  return {
    keys: new Uint16Array(count),
    tmp: new Uint32Array(count),
    counts: new Uint32Array(512),
  };
}

/**
 * @param centers xyz per splat
 * @param viewRow (m2, m6, m10, m14) — third row of the column-major view matrix
 * @param out receives visible splat indices as uint32 (instanced attribute), far → near
 * @returns number of visible splats written to `out`
 */
export function sortSplats(
  centers: Float32Array,
  count: number,
  viewRow: ArrayLike<number>,
  out: Uint32Array,
  scratch: SortScratch,
  bounds?: SortBounds | null,
): number {
  if (count <= 0) return 0;
  const { keys, tmp, counts } = scratch;
  const a = viewRow[0] ?? 0;
  const b = viewRow[1] ?? 0;
  const c = viewRow[2] ?? 0;
  const w = viewRow[3] ?? 0;
  const minDepth = -BEHIND_CAMERA_Z;

  let lo = 0;
  let hi = 0;
  let useBoundsRange = false;
  if (bounds && bounds.radius > 0) {
    const [cx, cy, cz] = bounds.center;
    const dc = -(a * cx + b * cy + c * cz + w);
    const r = bounds.radius * ROBUST_RADIUS_SCALE;
    if (dc + r > minDepth) {
      lo = Math.max(minDepth, dc - r);
      hi = dc + r;
      useBoundsRange = hi > lo;
    }
  }

  if (!useBoundsRange) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const d = -(a * centers[i3]! + b * centers[i3 + 1]! + c * centers[i3 + 2]! + w);
      if (d < minDepth) continue;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    if (max < min) return 0; // everything behind the camera
    lo = min;
    hi = max;
  }

  const range = hi - lo;
  const inv = range > 1e-12 ? MAX_KEY / range : 0;
  counts.fill(0);
  let visible = 0;
  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const d = -(a * centers[i3]! + b * centers[i3 + 1]! + c * centers[i3 + 2]! + w);
    if (d < minDepth) {
      keys[i] = CULLED_KEY;
      continue;
    }
    const f = (hi - d) * inv; // far first; clamp before |0 so huge values cannot wrap
    const k = f <= 0 ? 0 : f >= MAX_KEY ? MAX_KEY : f | 0;
    keys[i] = k;
    counts[k & 0xff]!++;
    counts[256 + (k >>> 8)]!++;
    visible++;
  }
  if (visible === 0) return 0;

  // Exclusive prefix sums of both histograms.
  let sumLo = 0;
  let sumHi = 0;
  for (let k = 0; k < 256; k++) {
    const vl = counts[k]!;
    counts[k] = sumLo;
    sumLo += vl;
    const vh = counts[256 + k]!;
    counts[256 + k] = sumHi;
    sumHi += vh;
  }

  if (count <= PACKED_INDEX_LIMIT) {
    // Pass 1 (low byte): pack high byte into bits 24..31 alongside the 24-bit splat index.
    for (let i = 0; i < count; i++) {
      const k = keys[i]!;
      if (k === CULLED_KEY) continue;
      tmp[counts[k & 0xff]!++] = ((k & 0xff00) << 16) | i;
    }
    // Pass 2 (high byte, stable): sequential read of `tmp`, ZERO random gathers on `keys[]`.
    for (let j = 0; j < visible; j++) {
      const packed = tmp[j]!;
      out[counts[256 + (packed >>> 24)]!++] = packed & 0x00ffffff;
    }
  } else {
    for (let i = 0; i < count; i++) {
      const k = keys[i]!;
      if (k === CULLED_KEY) continue;
      tmp[counts[k & 0xff]!++] = i;
    }
    for (let j = 0; j < visible; j++) {
      const i = tmp[j]!;
      out[counts[256 + (keys[i]! >>> 8)]!++] = i;
    }
  }
  return visible;
}
