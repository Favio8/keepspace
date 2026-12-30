/**
 * CPU ray ↔ Gaussian picking against the exact splat buffer that is rendered.
 * Each candidate (opacity > 0.10) is tested in its own ellipsoid frame (Mahalanobis distance),
 * then hits are composited front-to-back like the renderer does; the surface is where the
 * accumulated alpha first reaches 0.5 (PRD §5.3). No hit → null → ERR_NO_SURFACE_HIT.
 *
 * Acceleration: splats are bucketed in Morton (Z-curve) order into blocks of 128, and each
 * block stores the AABB of its splats' 3σ extents. Hit blocks are sorted front-to-back by
 * entry distance `t0` so rays early-terminate once accumulated alpha reaches `surfaceAlpha`
 * before the next block starts — skipping all occluded blocks behind the front surface.
 * 射线与高斯椭球求交（前到后 alpha 累积 ≥0.5 视为表面）；AABB 分块按进入距离 t0 前→后排序并提前终止。
 */
import type { Vec3 } from "../bridge/protocol";
import type { SplatData } from "./splat/splatData";

export interface PickHit {
  point: Vec3;
  /** Distance along the (normalized) ray. */
  t: number;
  splatIndex: number;
  /** Accumulated alpha at the returned point (0..1). */
  alpha: number;
}

export interface PickOptions {
  minOpacity?: number;
  /** Ellipsoid extent in std-devs considered part of a splat. */
  sigmaCutoff?: number;
  surfaceAlpha?: number;
  near?: number;
  far?: number;
}

/** Default opacity floor. Brush builds desks/walls from layered 0.15–0.35 translucent splats. */
export const DEFAULT_MIN_OPACITY = 0.1;
const DEFAULT_SIGMA = 3;
export const PICK_BLOCK_SIZE = 128;

export interface PickIndex {
  /** Splat indices in Morton order; block b covers order[b*128 .. b*128+127]. */
  order: Uint32Array;
  /** [minX, minY, minZ, maxX, maxY, maxZ] per block (3σ-expanded, opacity-filtered). */
  boxes: Float32Array;
  blockCount: number;
  /** Splats with alpha byte ≤ this were left out of the boxes (they can never be picked). */
  alphaFloor: number;
  sigma: number;
  buildMs: number;
}

const indexCache = new WeakMap<SplatData, PickIndex>();

function part1By2(v: number): number {
  v &= 0x1f;
  v = (v | (v << 8)) & 0x0300f00f;
  v = (v | (v << 4)) & 0x030c30c3;
  v = (v | (v << 2)) & 0x09249249;
  return v;
}

const GRID = 32; // 32³ Morton cells → 15-bit keys → one counting-sort pass

/** Builds (or returns the cached) chunked-AABB index for `data`. ~10 ms for 500k splats. */
export function buildPickIndex(data: SplatData, sigma = DEFAULT_SIGMA, minOpacity = DEFAULT_MIN_OPACITY): PickIndex {
  const cached = indexCache.get(data);
  if (cached && cached.sigma === sigma && cached.alphaFloor <= minOpacity * 255) return cached;
  const t0 = performance.now();
  const n = data.count;
  const { centers: c, scales: s, colors } = data;
  const { center, radius } = data.bounds;
  const alphaFloor = minOpacity * 255;
  const ext = Math.max(radius * 2.5, 1e-3);
  const lx = center[0] - ext, ly = center[1] - ext, lz = center[2] - ext;
  const q = GRID / (2 * ext);
  const keys = new Uint16Array(n);
  const reach = new Float32Array(n);
  const counts = new Uint32Array(GRID * GRID * GRID);
  for (let i = 0; i < n; i++) {
    const x = Math.min(GRID - 1, Math.max(0, ((c[i * 3]! - lx) * q) | 0));
    const y = Math.min(GRID - 1, Math.max(0, ((c[i * 3 + 1]! - ly) * q) | 0));
    const z = Math.min(GRID - 1, Math.max(0, ((c[i * 3 + 2]! - lz) * q) | 0));
    const key = part1By2(x) | (part1By2(y) << 1) | (part1By2(z) << 2);
    keys[i] = key;
    counts[key]!++;
    const sx = s[i * 3]!, sy = s[i * 3 + 1]!, sz = s[i * 3 + 2]!;
    reach[i] = colors[i * 4 + 3]! <= alphaFloor ? -1 : sigma * (sx > sy ? (sx > sz ? sx : sz) : sy > sz ? sy : sz);
  }
  let sum = 0;
  for (let k = 0; k < counts.length; k++) {
    const v = counts[k]!;
    counts[k] = sum;
    sum += v;
  }
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[counts[keys[i]!]!++] = i;

  const blockCount = Math.ceil(n / PICK_BLOCK_SIZE);
  const boxes = new Float32Array(blockCount * 6);
  for (let b = 0; b < blockCount; b++) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    const end = Math.min(n, (b + 1) * PICK_BLOCK_SIZE);
    for (let k = b * PICK_BLOCK_SIZE; k < end; k++) {
      const i = order[k]!;
      const r = reach[i]!;
      if (r < 0) continue;
      const px = c[i * 3]!, py = c[i * 3 + 1]!, pz = c[i * 3 + 2]!;
      if (px - r < x0) x0 = px - r;
      if (py - r < y0) y0 = py - r;
      if (pz - r < z0) z0 = pz - r;
      if (px + r > x1) x1 = px + r;
      if (py + r > y1) y1 = py + r;
      if (pz + r > z1) z1 = pz + r;
    }
    const o = b * 6;
    boxes[o] = x0; boxes[o + 1] = y0; boxes[o + 2] = z0;
    boxes[o + 3] = x1; boxes[o + 4] = y1; boxes[o + 5] = z1;
  }
  const index: PickIndex = { order, boxes, blockCount, alphaFloor, sigma, buildMs: performance.now() - t0 };
  indexCache.set(data, index);
  return index;
}

/** Slab test returning entry distance `t0` if the ray segment [near, far] hits block b, or -1 on miss. */
function rayBoxEntry(
  boxes: Float32Array,
  b: number,
  ox: number,
  oy: number,
  oz: number,
  ix: number,
  iy: number,
  iz: number,
  near: number,
  far: number,
): number {
  const o = b * 6;
  if (boxes[o]! > boxes[o + 3]!) return -1;
  let t0 = near, t1 = far;
  let ta = (boxes[o]! - ox) * ix, tb = (boxes[o + 3]! - ox) * ix;
  if (ta > tb) { const s = ta; ta = tb; tb = s; }
  if (ta > t0) t0 = ta;
  if (tb < t1) t1 = tb;
  if (t0 > t1) return -1;
  ta = (boxes[o + 1]! - oy) * iy; tb = (boxes[o + 4]! - oy) * iy;
  if (ta > tb) { const s = ta; ta = tb; tb = s; }
  if (ta > t0) t0 = ta;
  if (tb < t1) t1 = tb;
  if (t0 > t1) return -1;
  ta = (boxes[o + 2]! - oz) * iz; tb = (boxes[o + 5]! - oz) * iz;
  if (ta > tb) { const s = ta; ta = tb; tb = s; }
  if (ta > t0) t0 = ta;
  if (tb < t1) t1 = tb;
  return t0 <= t1 ? t0 : -1;
}

interface Candidate { t: number; a: number; i: number }

// Pending intersections form a min-heap. Large translucent surfaces can intersect
// thousands of overlapping boxes. Sorting the entire hit list at every box used
// to revisit the same far hits quadratically. Ties follow the stable source order.
const earlier = (a: Candidate, b: Candidate): boolean => a.t < b.t || (a.t === b.t && a.i < b.i);
function enqueueHit(hits: Candidate[], hit: Candidate): void {
  let at = hits.length;
  while (at > 0) {
    const parent = (at - 1) >>> 1;
    if (!earlier(hit, hits[parent]!)) break;
    hits[at] = hits[parent]!;
    at = parent;
  }
  hits[at] = hit;
}

function dequeueHit(hits: Candidate[]): Candidate {
  const first = hits[0]!;
  const last = hits.pop()!;
  if (hits.length > 0) {
    let at = 0;
    while (2 * at + 1 < hits.length) {
      let child = 2 * at + 1;
      if (child + 1 < hits.length && earlier(hits[child + 1]!, hits[child]!)) child++;
      if (!earlier(hits[child]!, last)) break;
      hits[at] = hits[child]!;
      at = child;
    }
    hits[at] = last;
  }
  return first;
}

// Reusable scratch arrays for block sorting & hit accumulation (zero per-pick array churn).
let scratchCap = 0;
let scratchBlocks = new Int32Array(0);
let scratchT0 = new Float64Array(0);
const scratchHits: Candidate[] = [];

function ensureScratch(cap: number): void {
  if (cap <= scratchCap) return;
  const next = Math.max(256, cap);
  scratchBlocks = new Int32Array(next);
  scratchT0 = new Float64Array(next);
  scratchCap = next;
}

/** In-place quicksort of parallel (blocks, t0) arrays by entry distance ascending. */
function sortHitBlocks(blocks: Int32Array, t0: Float64Array, lo: number, hi: number): void {
  while (lo < hi) {
    if (hi - lo < 16) {
      for (let i = lo + 1; i <= hi; i++) {
        const keyT = t0[i]!;
        const keyB = blocks[i]!;
        let j = i - 1;
        while (j >= lo && t0[j]! > keyT) {
          t0[j + 1] = t0[j]!;
          blocks[j + 1] = blocks[j]!;
          j--;
        }
        t0[j + 1] = keyT;
        blocks[j + 1] = keyB;
      }
      return;
    }
    const pivot = t0[(lo + hi) >> 1]!;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (t0[i]! < pivot) i++;
      while (t0[j]! > pivot) j--;
      if (i <= j) {
        const tt = t0[i]!; t0[i] = t0[j]!; t0[j] = tt;
        const tb = blocks[i]!; blocks[i] = blocks[j]!; blocks[j] = tb;
        i++;
        j--;
      }
    }
    if (j - lo < hi - i) {
      if (lo < j) sortHitBlocks(blocks, t0, lo, j);
      lo = i;
    } else {
      if (i < hi) sortHitBlocks(blocks, t0, i, hi);
      hi = j;
    }
  }
}

/** Ray in the splat buffer's own (mesh-local) space; `dir` need not be normalized. */
export function pickSplat(data: SplatData, origin: Vec3, dir: Vec3, opts: PickOptions = {}): PickHit | null {
  const minOpacity = opts.minOpacity ?? DEFAULT_MIN_OPACITY;
  const cutoff = opts.sigmaCutoff ?? DEFAULT_SIGMA;
  const cutoff2 = cutoff * cutoff;
  const surfaceAlpha = opts.surfaceAlpha ?? 0.5;
  const near = opts.near ?? 1e-3;
  const far = opts.far ?? Infinity;
  const [ox, oy, oz] = origin;
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (!Number.isFinite(len) || len <= 0 || !origin.every(Number.isFinite) || far < near) return null;
  const dx = dir[0] / len, dy = dir[1] / len, dz = dir[2] / len;
  const { centers: c, scales: s, rotations: q, colors } = data;
  const minAlphaByte = minOpacity * 255;
  const hits = scratchHits;
  hits.length = 0;
  let transmittance = 1;
  let clipT = far;
  let clipIndex = Infinity;
  let batchEnd: Candidate | undefined;
  let batchTransmission = 1;
  const consumeBefore = (nextT0: number): PickHit | null => {
    while (hits.length && hits[0]!.t < nextT0) {
      const hit = dequeueHit(hits);
      transmittance *= 1 - Math.min(0.99, hit.a);
      if (1 - transmittance >= surfaceAlpha) {
        hits.length = 0;
        return toHit(origin, [dx, dy, dz], hit, 1 - transmittance);
      }
    }
    return null;
  };

  const test = (i: number): void => {
    if (colors[i * 4 + 3]! <= minAlphaByte) return;
    const vx = c[i * 3]! - ox, vy = c[i * 3 + 1]! - oy, vz = c[i * 3 + 2]! - oz;
    const tc = vx * dx + vy * dy + vz * dz;
    const sx = s[i * 3]!, sy = s[i * 3 + 1]!, sz = s[i * 3 + 2]!;
    const reach = cutoff * Math.max(sx, sy, sz);
    if (tc < near - reach || tc > clipT + reach) return;
    const perp2 = vx * vx + vy * vy + vz * vz - tc * tc;
    if (perp2 > reach * reach) return;

    const w = q[i * 4]!, x = q[i * 4 + 1]!, y = q[i * 4 + 2]!, z = q[i * 4 + 3]!;
    const r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - w * z), r02 = 2 * (x * z + w * y);
    const r10 = 2 * (x * y + w * z), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - w * x);
    const r20 = 2 * (x * z - w * y), r21 = 2 * (y * z + w * x), r22 = 1 - 2 * (x * x + y * y);
    const isx = 1 / Math.max(sx, 1e-7), isy = 1 / Math.max(sy, 1e-7), isz = 1 / Math.max(sz, 1e-7);
    const lox = -(r00 * vx + r10 * vy + r20 * vz) * isx;
    const loy = -(r01 * vx + r11 * vy + r21 * vz) * isy;
    const loz = -(r02 * vx + r12 * vy + r22 * vz) * isz;
    const ldx = (r00 * dx + r10 * dy + r20 * dz) * isx;
    const ldy = (r01 * dx + r11 * dy + r21 * dz) * isy;
    const ldz = (r02 * dx + r12 * dy + r22 * dz) * isz;
    const dd = ldx * ldx + ldy * ldy + ldz * ldz;
    if (dd < 1e-20) return;
    const t = -(lox * ldx + loy * ldy + loz * ldz) / dd;
    if (!Number.isFinite(t) || t < near || t > clipT || (t === clipT && i > clipIndex)) return;
    const px = lox + t * ldx, py = loy + t * ldy, pz = loz + t * ldz;
    const m2 = px * px + py * py + pz * pz;
    if (!Number.isFinite(m2) || m2 > cutoff2) return;
    const a = (colors[i * 4 + 3]! / 255) * Math.exp(-0.5 * m2);
    const hit = { t, a, i };
    enqueueHit(hits, hit);
    // Any subset that is itself opaque enough bounds the final hit from
    // behind. Do not enqueue an arbitrarily deep stack of co-located splats.
    if (!batchEnd || earlier(batchEnd, hit)) batchEnd = hit;
    batchTransmission *= 1 - Math.min(0.99, a);
    if (1 - batchTransmission > surfaceAlpha + 1e-9) {
      clipT = batchEnd.t;
      clipIndex = batchEnd.i;
      batchEnd = undefined;
      batchTransmission = 1;
    }
  };

  if (minAlphaByte >= DEFAULT_MIN_OPACITY * 255 - 1e-6 && cutoff <= DEFAULT_SIGMA) {
    const index = buildPickIndex(data);
    const { order, boxes, blockCount } = index;
    const ix = 1 / (dx === 0 ? 1e-30 : dx), iy = 1 / (dy === 0 ? 1e-30 : dy), iz = 1 / (dz === 0 ? 1e-30 : dz);
    ensureScratch(blockCount);
    let hitCount = 0;
    for (let b = 0; b < blockCount; b++) {
      const entryT = rayBoxEntry(boxes, b, ox, oy, oz, ix, iy, iz, near, far);
      if (entryT >= 0) {
        scratchBlocks[hitCount] = b;
        scratchT0[hitCount] = entryT;
        hitCount++;
      }
    }
    if (hitCount > 1) sortHitBlocks(scratchBlocks, scratchT0, 0, hitCount - 1);

    // Traverse hit blocks front-to-back and early-terminate once all hits strictly in front of
    // the next block's entry `t0` already reach `surfaceAlpha` (guaranteed exact!).
    for (let hIdx = 0; hIdx < hitCount; hIdx++) {
      const nextT0 = scratchT0[hIdx]!;
      const result = consumeBefore(nextT0);
      if (result) return result;
      const b = scratchBlocks[hIdx]!;
      const end = Math.min(data.count, (b + 1) * PICK_BLOCK_SIZE);
      for (let k = b * PICK_BLOCK_SIZE; k < end; k++) test(order[k]!);
    }
  } else {
    for (let i = 0; i < data.count; i++) test(i);
  }
  return consumeBefore(Infinity);
}

function toHit(o: Vec3, d: Vec3, h: Candidate, alpha: number): PickHit {
  return {
    point: [o[0] + d[0] * h.t, o[1] + d[1] * h.t, o[2] + d[2] * h.t],
    t: h.t,
    splatIndex: h.i,
    alpha,
  };
}
