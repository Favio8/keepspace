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
  /**
   * RGB (meaning set by `colorDomain`) + linear opacity (sigmoid already applied), 0..255,
   * length 4n.
   */
  colors: Uint8Array;
  /**
   * How `colors[.rgb]` is encoded:
   * - "sh_dc": the SPZ DC byte, byte / 255 = f_dc · 0.15 + 0.5, i.e. base color
   *   0.5 + SH_C0 · f_dc spans [-0.44, +1.44] *unclamped* (SPZ, 3DGS PLY). The shader decodes
   *   it, adds the SH bands and clamps only below 0, matching the Brush / gsplat forward pass.
   * - "srgb": direct display color in [0, 1] (.splat, plain RGB point-cloud PLY).
   */
  colorDomain: ColorDomain;
  bounds: SplatBounds;
  /** SPZ FLAG_ANTIALIASED: trained with a 2D Mip filter; renderer applies opacity compensation. */
  antialiased?: boolean;
  /** Spherical-harmonics degree carried in `sh` (0 = view-independent color only). */
  shDegree: ShDegree;
  /**
   * Higher-order SH bands, length n · shCoeffs(shDegree) · 3, quantized like SPZ:
   * byte = clamp(round(coeff · 128 + 128)), coeff = (byte - 128) / 128. Per splat the order is
   * coefficient-major, RGB interleaved: [k0_r, k0_g, k0_b, k1_r, …], k = 3DGS rest index
   * (k0..2 degree 1, k3..7 degree 2, k8..14 degree 3). Absent for SH0 scenes.
   */
  sh?: Uint8Array;
}

export type ColorDomain = "sh_dc" | "srgb";
export type ShDegree = 0 | 1 | 2 | 3;

/** Hard safety cap on decoded Gaussian count to prevent OOM on malformed headers. */
export const MAX_SPLAT_COUNT = 20_000_000;
/** Safe log-scale bounds before exp(): [e^-15 ≈ 3e-7, e^10 ≈ 22026]. */
export const LOG_SCALE_MIN = -15;
export const LOG_SCALE_MAX = 10;

/** Non-DC SH coefficients per color channel for a degree: 0, 3, 8, 15. */
export function shCoeffs(degree: number): number {
  return degree === 1 ? 3 : degree === 2 ? 8 : degree === 3 ? 15 : 0;
}

/** Bytes of SH per splat in `SplatData.sh` for a degree: 0, 9, 24, 45. */
export const shBytesPerSplat = (degree: number): number => shCoeffs(degree) * 3;

/** SPZ color scale: DC byte / 255 = f_dc · COLOR_SCALE + 0.5. */
export const SPZ_COLOR_SCALE = 0.15;

/** f_dc → SPZ DC byte (the "sh_dc" color domain). Non-finite input sanitizes to neutral 128. */
export const encodeDcByte = (fdc: number): number =>
  Number.isFinite(fdc) ? Math.round(clamp01(fdc * SPZ_COLOR_SCALE + 0.5) * 255) : 128;

/** SPZ / KeepSpace SH quantization: coeff → byte (inverse of `(byte - 128) / 128`). Non-finite → 128. */
export const quantizeSh = (v: number): number => {
  if (!Number.isFinite(v)) return 128;
  const q = Math.round(v * 128 + 128);
  return q < 0 ? 0 : q > 255 ? 255 : q;
};

/** Clamps a log-scale to [-15, 10] before Math.exp(). */
export const clampLogScale = (v: number): number =>
  v < LOG_SCALE_MIN ? LOG_SCALE_MIN : v > LOG_SCALE_MAX ? LOG_SCALE_MAX : v;

export interface SplatBounds {
  min: [number, number, number];
  max: [number, number, number];
  /** Robust center (median-ish) and radius ignoring far outliers (floaters / sky). */
  center: [number, number, number];
  radius: number;
}

export const SH_C0 = 0.28209479177387814;

export const sigmoid = (x: number): number => (Number.isFinite(x) ? 1 / (1 + Math.exp(-x)) : x > 0 ? 1 : 0);

export const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

export function allocSplatData(count: number, colorDomain: ColorDomain = "sh_dc"): Omit<SplatData, "bounds"> {
  return {
    count,
    centers: new Float32Array(count * 3),
    scales: new Float32Array(count * 3),
    rotations: new Float32Array(count * 4),
    colors: new Uint8Array(count * 4),
    colorDomain,
    shDegree: 0,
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
 * Pick one repeatable row per non-overlapping stratum. A fixed stride systematically
 * drops one of two interleaved surfaces at 2:1. A stateless integer mix keeps every
 * SPZ plane in step even when a row straddles decompression chunks.
 */
export function sampledRow(index: number, count: number, retained: number): number {
  if (count === retained) return index;
  const begin = Math.floor(index * count / retained);
  const end = Math.floor((index + 1) * count / retained);
  if (end - begin < 2) return begin;
  let x = Math.imul(index ^ (index >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  const fraction = ((x ^ (x >>> 16)) >>> 0) / 0x100000000;
  return begin + Math.floor((end - begin) * fraction);
}

/**
 * Removes dead splats (opacity byte === 0) and malformed splats with non-finite center/scale
 * or negative scale. Compacts in place and shrinks backing buffers when > 10% are dropped.
 */
export function compactDeadSplats(d: Omit<SplatData, "bounds">): Omit<SplatData, "bounds"> {
  const n = d.count;
  const { centers: c, scales: s, rotations: r, colors: col } = d;
  const sh = d.sh && d.shDegree > 0 ? d.sh : null;
  const shStride = shBytesPerSplat(d.shDegree);
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (col[i * 4 + 3] === 0) continue;
    const i3 = i * 3;
    const cx = c[i3]!, cy = c[i3 + 1]!, cz = c[i3 + 2]!;
    const sx = s[i3]!, sy = s[i3 + 1]!, sz = s[i3 + 2]!;
    if (
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
      || !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)
      || sx < 0 || sy < 0 || sz < 0
    ) {
      continue;
    }
    if (k !== i) {
      const k3 = k * 3;
      const k4 = k * 4;
      const i4 = i * 4;
      c[k3] = cx; c[k3 + 1] = cy; c[k3 + 2] = cz;
      s[k3] = sx; s[k3 + 1] = sy; s[k3 + 2] = sz;
      r[k4] = r[i4]!; r[k4 + 1] = r[i4 + 1]!; r[k4 + 2] = r[i4 + 2]!; r[k4 + 3] = r[i4 + 3]!;
      col[k4] = col[i4]!; col[k4 + 1] = col[i4 + 1]!; col[k4 + 2] = col[i4 + 2]!; col[k4 + 3] = col[i4 + 3]!;
      if (sh) sh.copyWithin(k * shStride, i * shStride, (i + 1) * shStride);
    }
    k++;
  }
  if (k === n) return d;
  const copy = n - k > n * 0.1;
  const cut = <T extends Float32Array | Uint8Array>(a: T, len: number): T => (copy ? a.slice(0, len) : a.subarray(0, len)) as T;
  const out = { ...d, count: k, centers: cut(c, k * 3), scales: cut(s, k * 3), rotations: cut(r, k * 4), colors: cut(col, k * 4) };
  if (sh) out.sh = cut(sh, k * shStride);
  return out;
}

export function computeBounds(centers: Float32Array, count: number): SplatBounds {
  if (count === 0) return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 1 };
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const n = Math.min(count, BOUNDS_SAMPLES);
  const axes = [new Float32Array(n), new Float32Array(n), new Float32Array(n)] as const;
  for (let i = 0; i < count; i++) {
    for (let a = 0; a < 3; a++) {
      const v = centers[i * 3 + a] ?? 0;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  }
  for (let k = 0; k < n; k++) {
    const j = sampledRow(k, count, n) * 3;
    axes[0][k] = centers[j]!;
    axes[1][k] = centers[j + 1]!;
    axes[2][k] = centers[j + 2]!;
  }
  const center: [number, number, number] = [0, 0, 0];
  let radius = 0;
  for (let a = 0; a < 3; a++) {
    const arr = axes[a]!.sort();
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


export interface DecodeBudget {
  maxPoints: number;
  maxDegree: ShDegree;
}

/** Mobile WebViews get a bounded working set even for desktop-quality archives. */
export function deviceBudget(): DecodeBudget | undefined {
  if (typeof navigator === "undefined") return;
  // iPadOS in desktop mode exposes a Mac UA but retains touch capabilities.
  const tablet = /Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
  if (!tablet && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return;
  const ram = (navigator as Navigator & {deviceMemory?: number}).deviceMemory || 4;
  if (ram <= 2) return {maxPoints: 250000, maxDegree: 1};
  if (ram <= 4) return {maxPoints: 500000, maxDegree: 2};
  return {maxPoints: 650000, maxDegree: 3};
}
