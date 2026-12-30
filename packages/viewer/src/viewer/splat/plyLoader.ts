import type { DecodeBudget } from "./splatData";
/**
 * Binary PLY loader for standard 3DGS exports (INRIA / Brush / gsplat / KeepSpace MockEngine).
 * Handles any property order, extra properties (normals, …) and both endiannesses.
 * Sanitizes non-finite coordinates/scales/colors and clamps log_scale ∈ [-15, 10].
 * 解析标准 3DGS 二进制 PLY：自动过滤 NaN/Inf 脏点、裁剪 log_scale ∈ [-15, 10]。
 */
import {
  allocSplatData,
  clamp01,
  clampLogScale,
  compactDeadSplats,
  computeBounds,
  encodeDcByte,
  MAX_SPLAT_COUNT,
  normalizeQuat,
  quantizeSh,
  sampledRow,
  shCoeffs,
  sigmoid,
  type ShDegree,
  type SplatData,
} from "./splatData";

type PlyType = "char" | "uchar" | "short" | "ushort" | "int" | "uint" | "float" | "double";

const TYPE_ALIASES: Record<string, PlyType> = {
  char: "char", int8: "char", uchar: "uchar", uint8: "uchar",
  short: "short", int16: "short", ushort: "ushort", uint16: "ushort",
  int: "int", int32: "int", uint: "uint", uint32: "uint",
  float: "float", float32: "float", double: "double", float64: "double",
};
const TYPE_SIZE: Record<PlyType, number> = {
  char: 1, uchar: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, double: 8,
};

interface PlyProperty { name: string; type: PlyType; offset: number }
interface PlyElement { name: string; count: number; stride: number; props: PlyProperty[]; hasList: boolean }

export interface PlyHeader {
  littleEndian: boolean;
  headerLength: number;
  elements: PlyElement[];
}

export function parsePlyHeader(bytes: Uint8Array): PlyHeader {
  const probe = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 64 * 1024)));
  const end = probe.indexOf("end_header");
  if (!probe.startsWith("ply") || end < 0) throw new Error("Not a PLY file (missing ply / end_header)");
  let headerLength = end + "end_header".length;
  if (probe[headerLength] === "\r") headerLength++;
  if (probe[headerLength] === "\n") headerLength++;

  const lines = probe.slice(0, end).split(/\r?\n/);
  let littleEndian = true;
  const elements: PlyElement[] = [];
  for (const line of lines) {
    const t = line.trim().split(/\s+/);
    if (t[0] === "format") {
      if (t[1] === "ascii") throw new Error("ASCII PLY is not supported; export binary_little_endian");
      littleEndian = t[1] !== "binary_big_endian";
    } else if (t[0] === "element") {
      const cnt = Number(t[2] ?? 0);
      if (!Number.isSafeInteger(cnt) || cnt < 0) throw new Error(`Invalid PLY element count: ${t[2] ?? "?"}`);
      elements.push({ name: t[1] ?? "", count: cnt, stride: 0, props: [], hasList: false });
    } else if (t[0] === "property") {
      const el = elements[elements.length - 1];
      if (!el) continue;
      if (t[1] === "list") {
        el.hasList = true;
        continue;
      }
      const type = TYPE_ALIASES[t[1] ?? ""];
      if (!type) throw new Error(`Unsupported PLY property type: ${t[1] ?? "?"}`);
      el.props.push({ name: t[2] ?? "", type, offset: el.stride });
      el.stride += TYPE_SIZE[type];
    }
  }
  return { littleEndian, headerLength, elements };
}

const SCRATCH_BYTES = 64 * 1024;

function readValue(view: DataView, type: PlyType, o: number, le: boolean): number {
  switch (type) {
    case "char": return view.getInt8(o);
    case "uchar": return view.getUint8(o);
    case "short": return view.getInt16(o, le);
    case "ushort": return view.getUint16(o, le);
    case "int": return view.getInt32(o, le);
    case "uint": return view.getUint32(o, le);
    case "float": return view.getFloat32(o, le);
    case "double": return view.getFloat64(o, le);
  }
}

function shProperties(props: PlyProperty[]): { degree: ShDegree; props: PlyProperty[] } | null {
  const rest = new Map<number, PlyProperty>();
  for (const p of props) {
    const m = /^f_rest_(\d+)$/.exec(p.name);
    if (m) rest.set(Number(m[1]), p);
  }
  const count = rest.size;
  if (count < 9 || count % 3 !== 0) return null;
  for (let i = 0; i < count; i++) if (!rest.has(i)) return null;
  const K = count / 3;
  const degree: ShDegree = K >= 15 ? 3 : K >= 8 ? 2 : 1;
  const coeffs = shCoeffs(degree);
  const out: PlyProperty[] = [];
  for (let j = 0; j < coeffs; j++) for (let c = 0; c < 3; c++) out.push(rest.get(c * K + j)!);
  return { degree, props: out };
}

const safeRgbByte = (v: number): number => (Number.isFinite(v) ? Math.round(clamp01(v / 255) * 255) : 0);

/** Accepts an ArrayBuffer or any Uint8Array view without copying. */
export function loadPly(input: ArrayBuffer | Uint8Array, budget?: DecodeBudget): SplatData {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const header = parsePlyHeader(bytes);
  let offset = header.headerLength;
  let vertex: PlyElement | undefined;
  for (const el of header.elements) {
    if (el.name === "vertex") {
      vertex = el;
      break;
    }
    if (el.hasList) throw new Error(`PLY element "${el.name}" with list precedes vertex data`);
    offset += el.count * el.stride;
  }
  if (!vertex) throw new Error("PLY has no vertex element");
  if (vertex.hasList) throw new Error("PLY vertex element contains list properties");
  if (header.elements.some((e) => e.name === "chunk")) {
    throw new Error("Compressed (chunked) PLY is not supported; export standard 3DGS PLY or .spz");
  }
  let n = vertex.count;
  if (n > MAX_SPLAT_COUNT) throw new Error(`PLY vertex count ${n} exceeds safety limit (${MAX_SPLAT_COUNT})`);
  const stride = vertex.stride;
  if (offset + n * stride > bytes.length) {
    throw new Error(`PLY truncated: need ${offset + n * stride} bytes, have ${bytes.length}`);
  }
  const props = vertex.props;
  const find = (name: string): PlyProperty | null => props.find((x) => x.name === name) ?? null;
  const need = (name: string): PlyProperty => {
    const p = find(name);
    if (!p) throw new Error(`PLY vertex missing required property "${name}"`);
    return p;
  };
  const pos = [need("x"), need("y"), need("z")];
  const dc = [find("f_dc_0"), find("f_dc_1"), find("f_dc_2")];
  const rgb = [find("red"), find("green"), find("blue")];
  const op = find("opacity");
  const sc = [find("scale_0"), find("scale_1"), find("scale_2")];
  const rot = [find("rot_0"), find("rot_1"), find("rot_2"), find("rot_3")];
  const isGaussian = sc.every(Boolean) && rot.every(Boolean);
  const hasDc = dc.every(Boolean);
  const hasRgb = rgb.every(Boolean);
  const shInfo = hasDc ? shProperties(props) : null;
  if (shInfo && budget && shInfo.degree > budget.maxDegree) {
    shInfo.degree = budget.maxDegree;
    shInfo.props = shInfo.props.slice(0, shCoeffs(budget.maxDegree) * 3);
  }
  const inputCount = n;
  n = Math.min(inputCount, budget?.maxPoints ?? inputCount);
  const shProps = shInfo?.props ?? null;
  const shStride = shProps?.length ?? 0;

  const out = allocSplatData(n, hasDc ? "sh_dc" : "srgb");
  const { centers, scales, rotations, colors } = out;
  const sh = shInfo ? new Uint8Array(n * shStride) : undefined;
  if (sh && shInfo) {
    out.sh = sh;
    out.shDegree = shInfo.degree;
  }
  const le = header.littleEndian;
  const absOffset = bytes.byteOffset + offset;

  if (n === inputCount && le && stride % 4 === 0 && props.every((p) => p.type === "float")) {
    const strideF = stride / 4;
    const k = (p: PlyProperty | null): number => (p ? p.offset / 4 : -1);
    const kx = k(pos[0]!), ky = k(pos[1]!), kz = k(pos[2]!);
    const kd0 = k(dc[0]!), kd1 = k(dc[1]!), kd2 = k(dc[2]!);
    const kc0 = k(rgb[0]!), kc1 = k(rgb[1]!), kc2 = k(rgb[2]!);
    const ko = k(op);
    const ks0 = k(sc[0]!), ks1 = k(sc[1]!), ks2 = k(sc[2]!);
    const kr0 = k(rot[0]!), kr1 = k(rot[1]!), kr2 = k(rot[2]!), kr3 = k(rot[3]!);
    const kSh = sh && shProps ? Int32Array.from(shProps, k) : null;
    const decodeRows = (floats: Float32Array, i0: number, i1: number, base: number): void => {
      for (let i = i0; i < i1; i++) {
        const b = i * strideF + base;
        const px = floats[b + kx]!, py = floats[b + ky]!, pz = floats[b + kz]!;
        centers[i * 3] = px;
        centers[i * 3 + 1] = py;
        centers[i * 3 + 2] = pz;
        if (kSh) {
          const o = i * shStride;
          for (let j = 0; j < shStride; j++) sh![o + j] = quantizeSh(floats[b + kSh[j]!]!);
        }
        if (hasDc) {
          colors[i * 4] = encodeDcByte(floats[b + kd0]!);
          colors[i * 4 + 1] = encodeDcByte(floats[b + kd1]!);
          colors[i * 4 + 2] = encodeDcByte(floats[b + kd2]!);
        } else if (hasRgb) {
          colors[i * 4] = safeRgbByte(floats[b + kc0]!);
          colors[i * 4 + 1] = safeRgbByte(floats[b + kc1]!);
          colors[i * 4 + 2] = safeRgbByte(floats[b + kc2]!);
        } else {
          colors[i * 4] = colors[i * 4 + 1] = colors[i * 4 + 2] = 204;
        }
        const rawOp = ko >= 0 ? floats[b + ko]! : 10;
        let alphaByte = ko >= 0 ? (Number.isNaN(rawOp) ? 0 : Math.round(clamp01(sigmoid(rawOp)) * 255)) : 255;
        if (isGaussian) {
          const ls0 = floats[b + ks0]!, ls1 = floats[b + ks1]!, ls2 = floats[b + ks2]!;
          if (!Number.isFinite(ls0) || !Number.isFinite(ls1) || !Number.isFinite(ls2)) {
            alphaByte = 0;
          } else {
            scales[i * 3] = Math.exp(clampLogScale(ls0));
            scales[i * 3 + 1] = Math.exp(clampLogScale(ls1));
            scales[i * 3 + 2] = Math.exp(clampLogScale(ls2));
          }
          rotations[i * 4] = floats[b + kr0]!;
          rotations[i * 4 + 1] = floats[b + kr1]!;
          rotations[i * 4 + 2] = floats[b + kr2]!;
          rotations[i * 4 + 3] = floats[b + kr3]!;
          normalizeQuat(rotations, i);
        } else {
          rotations[i * 4] = 1;
        }
        colors[i * 4 + 3] = alphaByte;
      }
    };
    if (absOffset % 4 === 0) {
      decodeRows(new Float32Array(bytes.buffer, absOffset, n * strideF), 0, n, 0);
    } else {
      const rowsPerChunk = Math.max(1, Math.floor(SCRATCH_BYTES / stride));
      const scratch = new Float32Array(rowsPerChunk * strideF);
      const scratchBytes = new Uint8Array(scratch.buffer);
      for (let i0 = 0; i0 < n; i0 += rowsPerChunk) {
        const i1 = Math.min(n, i0 + rowsPerChunk);
        scratchBytes.set(bytes.subarray(offset + i0 * stride, offset + i1 * stride));
        decodeRows(scratch, i0, i1, -i0 * strideF);
      }
    }
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const get = (p: PlyProperty, base: number): number => readValue(view, p.type, base + p.offset, le);
    for (let i = 0; i < n; i++) {
      const base = offset + sampledRow(i, inputCount, n) * stride;
      centers[i * 3] = get(pos[0]!, base);
      centers[i * 3 + 1] = get(pos[1]!, base);
      centers[i * 3 + 2] = get(pos[2]!, base);
      if (sh && shProps) for (let j = 0; j < shStride; j++) sh[i * shStride + j] = quantizeSh(get(shProps[j]!, base));
      for (let c = 0; c < 3; c++) {
        const f = dc[c];
        const r = rgb[c];
        if (hasDc && f) colors[i * 4 + c] = encodeDcByte(get(f, base));
        else colors[i * 4 + c] = hasRgb && r ? safeRgbByte(get(r, base)) : 204;
      }
      const rawOp = op ? get(op, base) : 10;
      let alphaByte = op ? (Number.isNaN(rawOp) ? 0 : Math.round(clamp01(sigmoid(rawOp)) * 255)) : 255;
      if (isGaussian) {
        let scalesOk = true;
        for (let a = 0; a < 3; a++) {
          const ls = get(sc[a]!, base);
          if (!Number.isFinite(ls)) {
            scalesOk = false;
            break;
          }
          scales[i * 3 + a] = Math.exp(clampLogScale(ls));
        }
        if (!scalesOk) alphaByte = 0;
        for (let q = 0; q < 4; q++) rotations[i * 4 + q] = get(rot[q]!, base);
        normalizeQuat(rotations, i);
      } else {
        rotations[i * 4] = 1;
      }
      colors[i * 4 + 3] = alphaByte;
    }
  }

  const live = compactDeadSplats(out);
  const bounds = computeBounds(live.centers, live.count);
  if (!isGaussian) {
    const s = (bounds.radius * 2) / Math.max(1, Math.cbrt(live.count)) * 0.6;
    live.scales.fill(s);
  }
  return { ...live, bounds };
}
