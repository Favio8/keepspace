/**
 * 16-bit LSD radix sort of splats by view depth (back-to-front), O(n), zero allocations.
 * Two stable 8-bit passes over 256-bucket histograms (2 × 1 KB of counters, always L1-resident
 * on mobile cores) give 65,536 depth levels: sub-millimetre steps across a 10 m room (16× finer
 * than the former 4,096-bucket counting sort), so neighbouring splats practically never share a
 * key and the blend order no longer flickers ("sort popping").
 * Shared by the inline Web Worker and the synchronous main-thread fallback.
 *
 * - Splats strictly behind the camera (view z > 0.05) are dropped; the caller draws only the
 *   first `visibleCount` instances.
 * - The 65,536 depth levels span a robust range: actual [min, max] intersected with the
 *   camera-relative scene sphere (center ± 2·radius), so one far floater cannot squeeze the
 *   whole room into a handful of levels. Splats outside the range clamp to the end levels.
 * 按视深做 16 位基数排序（2 趟 8 位，远→近）：剔除相机背后的点并返回可见数量；深度按稳健场景范围映射。
 */
export interface SortScratch {
  depths: Float32Array;
  keys: Uint16Array;
  /** Intermediate order after the low-byte pass. */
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
export const SORT_LEVELS = 1 << SORT_BITS;
const MAX_KEY = SORT_LEVELS - 1;

export function createScratch(count: number): SortScratch {
  return { depths: new Float32Array(count), keys: new Uint16Array(count), tmp: new Uint32Array(count), counts: new Uint32Array(512) };
}

/**
 * @param centers xyz per splat
 * @param viewRow (m2, m6, m10, m14) — third row of the column-major model-view matrix
 * @param out receives visible splat indices as floats (instanced attribute), far → near
 * @returns number of visible splats written to `out`
 */
export function sortSplats(
  centers: Float32Array,
  count: number,
  viewRow: ArrayLike<number>,
  out: Float32Array,
  scratch: SortScratch,
  bounds?: SortBounds | null,
): number {
  const { depths, keys, tmp, counts } = scratch;
  const a = viewRow[0] ?? 0;
  const b = viewRow[1] ?? 0;
  const c = viewRow[2] ?? 0;
  const w = viewRow[3] ?? 0;
  const minDepth = -BEHIND_CAMERA_Z;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    // view-space z is negative in front of a three.js camera; depth = -z (larger = farther)
    const d = -(a * centers[i * 3]! + b * centers[i * 3 + 1]! + c * centers[i * 3 + 2]! + w);
    depths[i] = d;
    if (d < minDepth) continue;
    if (d < min) min = d;
    if (d > max) max = d;
  }
  if (max < min) return 0; // everything behind the camera

  let lo = min;
  let hi = max;
  if (bounds && bounds.radius > 0) {
    const [cx, cy, cz] = bounds.center;
    const dc = -(a * cx + b * cy + c * cz + w);
    const r = bounds.radius * ROBUST_RADIUS_SCALE;
    lo = Math.max(min, dc - r);
    hi = Math.min(max, dc + r);
    if (!(hi > lo)) {
      lo = min;
      hi = max;
    }
  }
  const range = hi - lo;
  const inv = range > 1e-12 ? MAX_KEY / range : 0;
  counts.fill(0);
  let visible = 0;
  for (let i = 0; i < count; i++) {
    const d = depths[i]!;
    if (d < minDepth) continue;
    const f = (hi - d) * inv; // far first; clamp before |0 so huge values cannot wrap
    const k = f <= 0 ? 0 : f >= MAX_KEY ? MAX_KEY : f | 0;
    keys[i] = k;
    counts[k & 0xff]!++;
    counts[256 + (k >>> 8)]!++;
    visible++;
  }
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
  // Pass 1 (low byte): visible splats in index order → tmp.
  for (let i = 0; i < count; i++) {
    if (depths[i]! < minDepth) continue;
    tmp[counts[keys[i]! & 0xff]!++] = i;
  }
  // Pass 2 (high byte, stable): tmp → out, fully ordered by the 16-bit key.
  for (let j = 0; j < visible; j++) {
    const i = tmp[j]!;
    out[counts[256 + (keys[i]! >>> 8)]!++] = i;
  }
  return visible;
}
