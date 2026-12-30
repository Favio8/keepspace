import type { DecodeBudget } from "./splatData";
/**
 * antimatter15 `.splat` loader: 32 bytes per Gaussian —
 * position f32×3, linear scale f32×3, RGBA u8×4 (direct display color, "srgb" domain),
 * quaternion u8×4 (w,x,y,z; (q*128)+128).
 * Compacts dead (α=0) and non-finite/invalid-scale splats via `compactDeadSplats()`.
 * `.splat` 格式：每个高斯 32 字节，自动过滤无效/透明高斯。
 */
import { allocSplatData, compactDeadSplats, computeBounds, MAX_SPLAT_COUNT, normalizeQuat, sampledRow, type SplatData } from "./splatData";

const ROW = 32;
const MAX_LINEAR_SCALE = Math.exp(10);

export function loadSplatFile(buffer: ArrayBuffer, budget?: DecodeBudget): SplatData {
  if (buffer.byteLength % ROW !== 0 || buffer.byteLength === 0) {
    throw new Error(`.splat size ${buffer.byteLength} is not a multiple of ${ROW} bytes`);
  }
  const count = buffer.byteLength / ROW;
  const n = Math.min(count, budget?.maxPoints ?? count);
  if (count > MAX_SPLAT_COUNT) throw new Error(`.splat count ${count} exceeds safety limit (${MAX_SPLAT_COUNT})`);
  const f32 = new Float32Array(buffer);
  const u8 = new Uint8Array(buffer);
  const out = allocSplatData(n, "srgb"); // RGBA8 display colors, no SH
  const { centers, scales, rotations, colors } = out;
  for (let i = 0; i < n; i++) {
    const row = sampledRow(i, count, n);
    const f = row * 8;
    const b = row * ROW;
    centers[i * 3] = f32[f]!;
    centers[i * 3 + 1] = f32[f + 1]!;
    centers[i * 3 + 2] = f32[f + 2]!;
    const sx = f32[f + 3]!, sy = f32[f + 4]!, sz = f32[f + 5]!;
    scales[i * 3] = sx > MAX_LINEAR_SCALE ? MAX_LINEAR_SCALE : sx;
    scales[i * 3 + 1] = sy > MAX_LINEAR_SCALE ? MAX_LINEAR_SCALE : sy;
    scales[i * 3 + 2] = sz > MAX_LINEAR_SCALE ? MAX_LINEAR_SCALE : sz;
    colors[i * 4] = u8[b + 24]!;
    colors[i * 4 + 1] = u8[b + 25]!;
    colors[i * 4 + 2] = u8[b + 26]!;
    colors[i * 4 + 3] = u8[b + 27]!;
    for (let q = 0; q < 4; q++) rotations[i * 4 + q] = (u8[b + 28 + q]! - 128) / 128;
    normalizeQuat(rotations, i);
  }
  const live = compactDeadSplats(out);
  return { ...live, bounds: computeBounds(live.centers, live.count) };
}
