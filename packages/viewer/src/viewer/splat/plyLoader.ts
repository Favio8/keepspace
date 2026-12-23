/**
 * Binary PLY loader for standard 3DGS exports (INRIA / Brush / gsplat / KeepSpace MockEngine).
 * Handles any property order, extra properties (normals, …) and both endiannesses.
 * f_rest_* (9 / 24 / 45, channel-major) → SH degree 1 / 2 / 3, quantized to the SPZ byte domain.
 * f_dc is stored as the SPZ DC byte ("sh_dc" domain, decoded unclamped on the GPU).
 * Plain colored point clouds (red/green/blue, no scales) get isotropic "srgb" splats.
 * 解析标准 3DGS 二进制 PLY：x,y,z,f_dc_0..2,opacity,scale_0..2,rot_0..3（其它属性自动跳过）。
 */
import {
  allocSplatData,
  clamp01,
  compactDeadSplats,
  computeBounds,
  encodeDcByte,
  normalizeQuat,
  quantizeSh,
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
      elements.push({ name: t[1] ?? "", count: Number(t[2] ?? 0), stride: 0, props: [], hasList: false });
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

/**
 * Unaligned vertex blocks (header length not a multiple of 4) are decoded through one reusable
 * 64 KB aligned scratch buffer instead of copying the whole vertex block (a 124 MB copy for a
 * 1M-splat INRIA export, doubling peak RAM right when the WebView is most memory-starved).
 */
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

/**
 * SH properties in `SplatData.sh` order (coefficient-major, RGB interleaved) plus the degree,
 * or null when the PLY has no usable f_rest_*. 3DGS stores f_rest channel-major: K = N / 3
 * coefficients per channel (N = 9 / 24 / 45 → degree 1 / 2 / 3), so coefficient j of channel c
 * is f_rest_{c·K + j}. A non-standard K keeps the largest complete degree.
 */
function shProperties(props: PlyProperty[]): { degree: ShDegree; props: PlyProperty[] } | null {
  const rest = new Map<number, PlyProperty>();
  for (const p of props) {
    const m = /^f_rest_(\d+)$/.exec(p.name);
    if (m) rest.set(Number(m[1]), p);
  }
  const count = rest.size;
  if (count < 9 || count % 3 !== 0) return null;
  for (let i = 0; i < count; i++) if (!rest.has(i)) return null; // gaps: not a 3DGS SH layout
  const K = count / 3;
  const degree: ShDegree = K >= 15 ? 3 : K >= 8 ? 2 : 1;
  const coeffs = shCoeffs(degree);
  const out: PlyProperty[] = [];
  for (let j = 0; j < coeffs; j++) for (let c = 0; c < 3; c++) out.push(rest.get(c * K + j)!);
  return { degree, props: out };
}

/** Accepts an ArrayBuffer or any Uint8Array view (e.g. a streamed buffer) without copying. */
export function loadPly(input: ArrayBuffer | Uint8Array): SplatData {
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
  const n = vertex.count;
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
  // SH bands only make sense on top of a DC term.
  const shInfo = hasDc ? shProperties(props) : null;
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

  if (le && stride % 4 === 0 && props.every((p) => p.type === "float")) {
    // Fast path (the common 3DGS case): direct Float32Array indexing, no DataView calls.
    // Zero-copy view when the vertex block is 4-byte aligned, else one aligned copy.
    const strideF = stride / 4;
    const k = (p: PlyProperty | null): number => (p ? p.offset / 4 : -1);
    const kx = k(pos[0]!), ky = k(pos[1]!), kz = k(pos[2]!);
    const kd0 = k(dc[0]!), kd1 = k(dc[1]!), kd2 = k(dc[2]!);
    const kc0 = k(rgb[0]!), kc1 = k(rgb[1]!), kc2 = k(rgb[2]!);
    const ko = k(op);
    const ks0 = k(sc[0]!), ks1 = k(sc[1]!), ks2 = k(sc[2]!);
    const kr0 = k(rot[0]!), kr1 = k(rot[1]!), kr2 = k(rot[2]!), kr3 = k(rot[3]!);
    const kSh = sh && shProps ? Int32Array.from(shProps, k) : null;
    /** Decodes rows [i0, i1) from `floats`, where row i starts at float index i * strideF + base. */
    const decodeRows = (floats: Float32Array, i0: number, i1: number, base: number): void => {
      for (let i = i0; i < i1; i++) {
        const b = i * strideF + base;
        centers[i * 3] = floats[b + kx]!;
        centers[i * 3 + 1] = floats[b + ky]!;
        centers[i * 3 + 2] = floats[b + kz]!;
        if (kSh) {
          const o = i * shStride;
          for (let j = 0; j < shStride; j++) sh![o + j] = quantizeSh(floats[b + kSh[j]!]!);
        }
        if (hasDc) {
          colors[i * 4] = encodeDcByte(floats[b + kd0]!);
          colors[i * 4 + 1] = encodeDcByte(floats[b + kd1]!);
          colors[i * 4 + 2] = encodeDcByte(floats[b + kd2]!);
        } else if (hasRgb) {
          colors[i * 4] = Math.round(clamp01(floats[b + kc0]! / 255) * 255);
          colors[i * 4 + 1] = Math.round(clamp01(floats[b + kc1]! / 255) * 255);
          colors[i * 4 + 2] = Math.round(clamp01(floats[b + kc2]! / 255) * 255);
        } else {
          colors[i * 4] = colors[i * 4 + 1] = colors[i * 4 + 2] = 204;
        }
        colors[i * 4 + 3] = ko >= 0 ? Math.round(clamp01(sigmoid(floats[b + ko]!)) * 255) : 255;
        if (isGaussian) {
          scales[i * 3] = Math.exp(floats[b + ks0]!);
          scales[i * 3 + 1] = Math.exp(floats[b + ks1]!);
          scales[i * 3 + 2] = Math.exp(floats[b + ks2]!);
          rotations[i * 4] = floats[b + kr0]!;
          rotations[i * 4 + 1] = floats[b + kr1]!;
          rotations[i * 4 + 2] = floats[b + kr2]!;
          rotations[i * 4 + 3] = floats[b + kr3]!;
          normalizeQuat(rotations, i);
        } else {
          rotations[i * 4] = 1;
        }
      }
    };
    if (absOffset % 4 === 0) {
      // Zero-copy view when the vertex block is 4-byte aligned.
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
      const base = offset + i * stride;
      centers[i * 3] = get(pos[0]!, base);
      centers[i * 3 + 1] = get(pos[1]!, base);
      centers[i * 3 + 2] = get(pos[2]!, base);
      if (sh && shProps) for (let j = 0; j < shStride; j++) sh[i * shStride + j] = quantizeSh(get(shProps[j]!, base));
      for (let c = 0; c < 3; c++) {
        const f = dc[c];
        const r = rgb[c];
        if (hasDc && f) colors[i * 4 + c] = encodeDcByte(get(f, base));
        else colors[i * 4 + c] = Math.round(clamp01(hasRgb && r ? get(r, base) / 255 : 0.8) * 255);
      }
      colors[i * 4 + 3] = Math.round(clamp01(op ? sigmoid(get(op, base)) : 1) * 255);
      if (isGaussian) {
        for (let a = 0; a < 3; a++) scales[i * 3 + a] = Math.exp(get(sc[a]!, base));
        for (let q = 0; q < 4; q++) rotations[i * 4 + q] = get(rot[q]!, base);
        normalizeQuat(rotations, i);
      } else {
        rotations[i * 4] = 1;
      }
    }
  }

  const live = compactDeadSplats(out);
  const bounds = computeBounds(live.centers, live.count);
  if (!isGaussian) {
    // Point cloud: isotropic splat sized to the average inter-point spacing.
    const s = (bounds.radius * 2) / Math.max(1, Math.cbrt(live.count)) * 0.6;
    live.scales.fill(s);
  }
  return { ...live, bounds };
}
