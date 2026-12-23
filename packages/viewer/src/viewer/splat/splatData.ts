/**
 * Format-agnostic, GPU-ready Gaussian splat buffer.
 * All loaders (.ply / .spz / .splat) decode into this layout; the renderer and the
 * CPU picker both read from it, so picking always uses the exact rendered geometry.
 * 所有格式统一解码为此结构，渲染与拾取共享同一份高斯数据。
 */
export interface SplatData {
  count: number;
  /** xyz world centers, length 3n */
  centers: Float32Array;
  /** linear (already exp'd) per-axis std-dev scale, length 3n */
  scales: Float32Array;
  /** normalized quaternion (w, x, y, z), length 4n */
  rotations: Float32Array;
  /** sRGB color + linear opacity (sigmoid already applied), 0..255, length 4n */
  colors: Uint8Array;
  bounds: SplatBounds;
  /** SPZ FLAG_ANTIALIASED: trained with a 2D Mip filter; renderer applies opacity compensation. */
  antialiased?: boolean;
  /**
   * Degree-1 spherical harmonics (view-dependent color), length 9n, quantized like SPZ:
   * byte = clamp(round(coeff * 128 + 128)), coeff = (byte - 128) / 128. Per splat the order is
   * [b0_r, b0_g, b0_b, b1_r, b1_g, b1_b, b2_r, b2_g, b2_b] (3DGS bands 1..3, i.e. the y, z, x
   * basis functions). Absent for SH0 scenes so they pay no extra RAM / VRAM / shader work.
   */
  sh1?: Uint8Array;
}

/** Bytes of degree-1 SH per splat in `SplatData.sh1` (3 bands × RGB). */
export const SH1_BYTES = 9;

/** SPZ / KeepSpace SH quantization: coeff → byte (inverse of `(byte - 128) / 128`). */
export const quantizeSh = (v: number): number => {
  const q = Math.round(v * 128 + 128);
  return q < 0 ? 0 : q > 255 ? 255 : q;
};

export interface SplatBounds {
  min: [number, number, number];
  max: [number, number, number];
  /** Robust center (median-ish) and radius ignoring far outliers (floaters / sky). */
  center: [number, number, number];
  radius: number;
}

export const SH_C0 = 0.28209479177387814;

export const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

export const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

export function allocSplatData(count: number): Omit<SplatData, "bounds"> {
  return {
    count,
    centers: new Float32Array(count * 3),
    scales: new Float32Array(count * 3),
    rotations: new Float32Array(count * 4),
    colors: new Uint8Array(count * 4),
  };
}

/** Normalizes quaternion at index i in-place; falls back to identity for degenerate input. */
export function normalizeQuat(rot: Float32Array, i: number): void {
  const o = i * 4;
  const w = rot[o] ?? 1;
  const x = rot[o + 1] ?? 0;
  const y = rot[o + 2] ?? 0;
  const z = rot[o + 3] ?? 0;
  const len = Math.hypot(w, x, y, z);
  if (len < 1e-12 || !Number.isFinite(len)) {
    rot[o] = 1;
    rot[o + 1] = 0;
    rot[o + 2] = 0;
    rot[o + 3] = 0;
    return;
  }
  rot[o] = w / len;
  rot[o + 1] = x / len;
  rot[o + 2] = y / len;
  rot[o + 3] = z / len;
}

function percentile(sorted: Float32Array, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

/** Sample budget for the robust center / radius percentiles. */
export const BOUNDS_SAMPLES = 16_384;

/**
 * Removes splats whose opacity byte is 0 (fully transparent "dead" Gaussians left behind by
 * pruning-free trainers). They are never drawn (shader culls α < 1/255) nor picked, yet they
 * cost texture memory, sort time and an instanced quad each. Compacts in place and returns the
 * surviving count. When more than 10% die, the arrays are reallocated so the memory is freed.
 */
export function compactDeadSplats(d: Omit<SplatData, "bounds">): Omit<SplatData, "bounds"> {
  const n = d.count;
  const { centers: c, scales: s, rotations: r, colors: col, sh1 } = d;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (col[i * 4 + 3] === 0) continue;
    if (k !== i) {
      c[k * 3] = c[i * 3]!; c[k * 3 + 1] = c[i * 3 + 1]!; c[k * 3 + 2] = c[i * 3 + 2]!;
      s[k * 3] = s[i * 3]!; s[k * 3 + 1] = s[i * 3 + 1]!; s[k * 3 + 2] = s[i * 3 + 2]!;
      r[k * 4] = r[i * 4]!; r[k * 4 + 1] = r[i * 4 + 1]!; r[k * 4 + 2] = r[i * 4 + 2]!; r[k * 4 + 3] = r[i * 4 + 3]!;
      col[k * 4] = col[i * 4]!; col[k * 4 + 1] = col[i * 4 + 1]!; col[k * 4 + 2] = col[i * 4 + 2]!; col[k * 4 + 3] = col[i * 4 + 3]!;
      if (sh1) sh1.copyWithin(k * SH1_BYTES, i * SH1_BYTES, (i + 1) * SH1_BYTES);
    }
    k++;
  }
  if (k === n) return d; // nothing dead (k === 0 yields count 0 → "zero Gaussians" error upstream)
  const copy = n - k > n * 0.1;
  const cut = <T extends Float32Array | Uint8Array>(a: T, len: number): T => (copy ? a.slice(0, len) : a.subarray(0, len)) as T;
  const out = { ...d, count: k, centers: cut(c, k * 3), scales: cut(s, k * 3), rotations: cut(r, k * 4), colors: cut(col, k * 4) };
  if (sh1) out.sh1 = cut(sh1, k * SH1_BYTES);
  return out;
}

export function computeBounds(centers: Float32Array, count: number): SplatBounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  // Robust percentile stats from ≤ ~16k evenly strided samples (3 tiny sorts instead of
  // sorting 200k floats per axis); min/max still see every splat.
  const step = Math.max(1, Math.floor(count / BOUNDS_SAMPLES));
  const n = Math.ceil(count / step);
  const axes = [new Float32Array(n), new Float32Array(n), new Float32Array(n)] as const;
  let k = 0;
  for (let i = 0; i < count; i++) {
    for (let a = 0; a < 3; a++) {
      const v = centers[i * 3 + a] ?? 0;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
    if (i % step === 0 && k < n) {
      axes[0][k] = centers[i * 3] ?? 0;
      axes[1][k] = centers[i * 3 + 1] ?? 0;
      axes[2][k] = centers[i * 3 + 2] ?? 0;
      k++;
    }
  }
  if (count === 0) return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 1 };
  const center: [number, number, number] = [0, 0, 0];
  let radius = 0;
  for (let a = 0; a < 3; a++) {
    const arr = axes[a]!.subarray(0, k).sort();
    const lo = percentile(arr, 0.02);
    const hi = percentile(arr, 0.98);
    center[a] = (lo + hi) / 2;
    radius = Math.max(radius, (hi - lo) / 2);
  }
  radius = Math.max(radius * Math.SQRT2, 0.05);
  return { min, max, center, radius };
}

/** Returns the largest linear scale axis — used for quick ray pre-rejection. */
export function maxScaleAt(data: SplatData, i: number): number {
  const s = data.scales;
  return Math.max(s[i * 3] ?? 0, s[i * 3 + 1] ?? 0, s[i * 3 + 2] ?? 0);
}
