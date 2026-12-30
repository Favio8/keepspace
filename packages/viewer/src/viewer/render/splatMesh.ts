/**
 * Pure Native WebGL2 3D Gaussian Splatting renderer mesh (zero Three.js).
 *
 * - Packed 32 B/splat `RGBA32UI` texture (`uSplats`, 2 texels per splat):
 *   Texel 2*i + 0: [floatBitsToUint(cx), floatBitsToUint(cy), floatBitsToUint(cz), rgba8]
 *   Texel 2*i + 1: [packHalf2x16(cxx/m, cxy/m), packHalf2x16(cxz/m, cyy/m), packHalf2x16(cyz/m, czz/m), floatBitsToUint(m)]
 *   CPU staging arrays are released immediately after `gl.texImage2D`.
 * - Optional SH degree 1–3 packed into `RGBA32UI` (`uSh`); 1×1 dummy for SH0.
 * - Double-buffered `Uint32` GPU VBOs (`gl.STREAM_DRAW` + atomic orphaning) with two VAOs so GPU
 *   draws and next-frame uploads never stall each other; skips upload when `visible === 0`.
 * 纯原生 WebGL2 高斯泼溅网格：32B 紧凑纹理 + 双缓冲 Uint32 VBO/VAO + 异步/同步深度排序。
 */
import { floatToUint32, packHalf2x16, type PerspectiveCamera } from "../math";
import { shBytesPerSplat, type SplatData } from "../splat/splatData";
import { createProgram, QUAD_SIGMA, splatFragmentShader, splatVertexShader, TEX_WIDTH } from "./splatShaders";
import { SplatSorter } from "./sorter";

const DEFAULT_MAX_TEXTURE_SIZE = 16384;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** SH degree actually renderable: 0 when the bands are missing or shorter than declared. */
function effectiveShDegree(data: SplatData): number {
  const d = data.shDegree;
  return d > 0 && data.sh && data.sh.length >= data.count * shBytesPerSplat(d) ? d : 0;
}

/**
 * Packs each splat's SH block (9 / 24 / 45 bytes for degree 1 / 2 / 3) into `degree` RGBA32UI
 * texels of 16 bytes (4 bytes per uint, little-endian).
 */
export function buildShTexels(src: Uint8Array, n: number, degree: number, height: number, sourceDegree = degree): Uint32Array {
  const srcStride = shBytesPerSplat(sourceDegree);
  const dstStride = shBytesPerSplat(degree);
  const block = degree * 16;
  const words = new Uint32Array(TEX_WIDTH * height * 4);
  if (LITTLE_ENDIAN) {
    const bytes = new Uint8Array(words.buffer);
    for (let i = 0; i < n; i++) bytes.set(src.subarray(i * srcStride, i * srcStride + dstStride), i * block);
    return words;
  }
  for (let i = 0; i < n; i++) {
    const s = i * srcStride;
    const o = (i * block) >> 2;
    for (let j = 0; j < dstStride; j++) words[o + (j >> 2)]! |= src[s + j]! << ((j & 3) * 8);
  }
  return words;
}

/**
 * Packs center + RGBA8 + normalized half-float 3D covariance + fp32 covariance scale
 * into 2 RGBA32UI texels (8 uint32 words = 32 bytes) per splat.
 */
export function buildPackedSplatTexels(data: SplatData, splatH: number): Uint32Array {
  const n = data.count;
  const { centers, scales, rotations, colors } = data;
  const out = new Uint32Array(TEX_WIDTH * splatH * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 8;
    const i3 = i * 3;
    const i4 = i * 4;
    // Texel 0: (cx, cy, cz, packedRGBA8)
    out[o] = floatToUint32(centers[i3]!);
    out[o + 1] = floatToUint32(centers[i3 + 1]!);
    out[o + 2] = floatToUint32(centers[i3 + 2]!);
    out[o + 3] = (colors[i4]! | (colors[i4 + 1]! << 8) | (colors[i4 + 2]! << 16) | (colors[i4 + 3]! << 24)) >>> 0;

    // Σ = R S Sᵀ Rᵀ
    const w = rotations[i4]!, x = rotations[i4 + 1]!, y = rotations[i4 + 2]!, z = rotations[i4 + 3]!;
    const sx = scales[i3]!, sy = scales[i3 + 1]!, sz = scales[i3 + 2]!;
    const m00 = (1 - 2 * (y * y + z * z)) * sx, m01 = 2 * (x * y - w * z) * sy, m02 = 2 * (x * z + w * y) * sz;
    const m10 = 2 * (x * y + w * z) * sx, m11 = (1 - 2 * (x * x + z * z)) * sy, m12 = 2 * (y * z - w * x) * sz;
    const m20 = 2 * (x * z - w * y) * sx, m21 = 2 * (y * z + w * x) * sy, m22 = (1 - 2 * (x * x + y * y)) * sz;

    const cxx = m00 * m00 + m01 * m01 + m02 * m02;
    const cxy = m00 * m10 + m01 * m11 + m02 * m12;
    const cxz = m00 * m20 + m01 * m21 + m02 * m22;
    const cyy = m10 * m10 + m11 * m11 + m12 * m12;
    const cyz = m10 * m20 + m11 * m21 + m12 * m22;
    const czz = m20 * m20 + m21 * m21 + m22 * m22;

    // Normalize by max diagonal so every entry lies in [-1, 1] with full fp32 scale range.
    const m = Math.max(cxx, cyy, czz, 1e-30);
    const invM = 1 / m;
    // Texel 1: [packHalf2x16(cxx/m, cxy/m), packHalf2x16(cxz/m, cyy/m), packHalf2x16(cyz/m, czz/m), m]
    out[o + 4] = packHalf2x16(cxx * invM, cxy * invM);
    out[o + 5] = packHalf2x16(cxz * invM, cyy * invM);
    out[o + 6] = packHalf2x16(cyz * invM, czz * invM);
    out[o + 7] = floatToUint32(m);
  }
  return out;
}

interface UniformLocs {
  uView: WebGLUniformLocation | null;
  uProj: WebGLUniformLocation | null;
  uNear: WebGLUniformLocation | null;
  uSplats: WebGLUniformLocation | null;
  uSh: WebGLUniformLocation | null;
  uShDegree: WebGLUniformLocation | null;
  uColorDomain: WebGLUniformLocation | null;
  uCameraPos: WebGLUniformLocation | null;
  uViewport: WebGLUniformLocation | null;
  uFocal: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  uAntialiased: WebGLUniformLocation | null;
}

function uploadUintTexture(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  data: Uint32Array,
  width: number,
  height: number,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, width, height, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, data);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

export class SplatMesh {
  readonly data: SplatData;
  private readonly gl: WebGL2RenderingContext;
  private readonly sorter: SplatSorter;
  private readonly maxTextureSize: number;

  private program: WebGLProgram | null = null;
  private locs: UniformLocs | null = null;
  private splatTex: WebGLTexture | null = null;
  private shTex: WebGLTexture | null = null;
  private quadVbo: WebGLBuffer | null = null;
  private quadEbo: WebGLBuffer | null = null;
  private indexVbos: [WebGLBuffer | null, WebGLBuffer | null] = [null, null];
  private vaos: [WebGLVertexArrayObject | null, WebGLVertexArrayObject | null] = [null, null];
  private vboSlot = 0;

  private _shDegree = 0;
  private _opacity = 1;
  private _visibleCount = 0;
  private _hasSorted = false;
  private latestIndices: Uint32Array;
  private disposed = false;

  constructor(gl: WebGL2RenderingContext, data: SplatData, maxTextureSize = DEFAULT_MAX_TEXTURE_SIZE) {
    this.gl = gl;
    this.data = data;
    this.maxTextureSize = Number.isFinite(maxTextureSize) && maxTextureSize > 0 ? Math.floor(maxTextureSize) : DEFAULT_MAX_TEXTURE_SIZE;

    const n = data.count;
    this.validateTextureLimits(n);

    const initial = new Uint32Array(n);
    this.latestIndices = initial;
    // No geometry is drawable until a real depth order has been uploaded.
    try {
      this.initGpuResources(initial, 0);
    } catch (error) {
      this.freeGpuResources();
      throw error;
    }

    const bounds = { center: data.bounds.center, radius: data.bounds.radius };
    this.sorter = new SplatSorter(data.centers, n, bounds, initial, (sorted, visible) => {
      this.latestIndices = sorted;
      this._visibleCount = visible;
      this._hasSorted = true;
      this.uploadSortedIndices(sorted, visible);
    });
  }

  private validateTextureLimits(n: number): { splatH: number; degree: number; shH: number; sourceDegree: number } {
    const limit = this.maxTextureSize;
    const splatH = Math.max(1, Math.ceil((n * 2) / TEX_WIDTH));
    if (splatH > limit) {
      const maxSplats = Math.floor((TEX_WIDTH * limit) / 2);
      throw new Error(
        `ERR_LOAD_FAILED: scene has ${n.toLocaleString()} splats (texture height ${splatH} exceeds GPU MAX_TEXTURE_SIZE ${limit}; max ~${maxSplats.toLocaleString()} splats)`,
      );
    }
    const sourceDegree = effectiveShDegree(this.data);
    let degree = sourceDegree;
    while (degree > 0 && Math.max(1, Math.ceil((n * degree) / TEX_WIDTH)) > limit) degree--;
    if (degree < sourceDegree) {
      console.warn(`[splat-mesh] SH texture height exceeds GPU MAX_TEXTURE_SIZE (${limit}); downgrading SH degree ${sourceDegree} → ${degree}`);
    }
    const shH = degree > 0 ? Math.max(1, Math.ceil((n * degree) / TEX_WIDTH)) : 1;
    return { splatH, degree, shH, sourceDegree };
  }

  private initGpuResources(indices: Uint32Array, visible: number): void {
    const gl = this.gl;
    const n = this.data.count;
    const { splatH, degree, shH, sourceDegree } = this.validateTextureLimits(n);
    this._shDegree = degree;

    // 1. Shader program & uniform locations
    const prog = createProgram(gl, splatVertexShader, splatFragmentShader);
    this.program = prog;
    this.locs = {
      uView: gl.getUniformLocation(prog, "uView"),
      uProj: gl.getUniformLocation(prog, "uProj"),
      uNear: gl.getUniformLocation(prog, "uNear"),
      uSplats: gl.getUniformLocation(prog, "uSplats"),
      uSh: gl.getUniformLocation(prog, "uSh"),
      uShDegree: gl.getUniformLocation(prog, "uShDegree"),
      uColorDomain: gl.getUniformLocation(prog, "uColorDomain"),
      uCameraPos: gl.getUniformLocation(prog, "uCameraPos"),
      uViewport: gl.getUniformLocation(prog, "uViewport"),
      uFocal: gl.getUniformLocation(prog, "uFocal"),
      uOpacity: gl.getUniformLocation(prog, "uOpacity"),
      uAntialiased: gl.getUniformLocation(prog, "uAntialiased"),
    };

    // Set static uniforms once
    gl.useProgram(prog);
    gl.uniform1i(this.locs.uSplats, 0);
    gl.uniform1i(this.locs.uSh, 1);
    gl.uniform1i(this.locs.uShDegree, degree);
    gl.uniform1f(this.locs.uColorDomain, this.data.colorDomain === "srgb" ? 0 : 1);
    gl.uniform1f(this.locs.uAntialiased, this.data.antialiased ? 1 : 0);
    gl.uniform1f(this.locs.uOpacity, this._opacity);

    // 2. Upload packed 32 B/splat RGBA32UI texture, then let CPU staging array be GC'd immediately
    const splatTex = gl.createTexture();
    if (!splatTex) throw new Error("Failed to allocate WebGL2 splat texture");
    this.splatTex = splatTex;
    {
      const packed = buildPackedSplatTexels(this.data, splatH);
      uploadUintTexture(gl, splatTex, packed, TEX_WIDTH, splatH);
    }

    // 3. Upload SH RGBA32UI texture (or 1x1 dummy for SH0)
    const shTex = gl.createTexture();
    if (!shTex) throw new Error("Failed to allocate WebGL2 SH texture");
    this.shTex = shTex;
    if (degree > 0 && this.data.sh) {
      const shWords = buildShTexels(this.data.sh, n, degree, shH, sourceDegree);
      uploadUintTexture(gl, shTex, shWords, TEX_WIDTH, shH);
    } else {
      uploadUintTexture(gl, shTex, new Uint32Array(4), 1, 1);
    }

    // 4. Static quad geometry + double-buffered Uint32 instanced index VBOs + paired VAOs
    const k = QUAD_SIGMA;
    const quadVbo = gl.createBuffer();
    const quadEbo = gl.createBuffer();
    const vbo0 = gl.createBuffer();
    const vbo1 = gl.createBuffer();
    const vao0 = gl.createVertexArray();
    const vao1 = gl.createVertexArray();
    this.quadVbo = quadVbo;
    this.quadEbo = quadEbo;
    this.indexVbos = [vbo0, vbo1];
    this.vaos = [vao0, vao1];
    if (!quadVbo || !quadEbo || !vbo0 || !vbo1 || !vao0 || !vao1) {
      throw new Error("Failed to allocate WebGL2 splat buffers");
    }
    this.vboSlot = 0;

    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-k, -k, k, -k, k, k, -k, k]), gl.STATIC_DRAW);

    const bindVao = (vao: WebGLVertexArrayObject, idxVbo: WebGLBuffer, seed: boolean): void => {
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadEbo);
      if (seed) gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, idxVbo);
      if (seed && visible > 0) {
        gl.bufferData(gl.ARRAY_BUFFER, indices, gl.STREAM_DRAW, 0, visible);
      } else {
        gl.bufferData(gl.ARRAY_BUFFER, Math.max(4, n * 4), gl.STREAM_DRAW);
      }
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
      gl.vertexAttribDivisor(1, 1);
    };
    bindVao(vao0, vbo0, true);
    bindVao(vao1, vbo1, false);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  private uploadSortedIndices(sorted: Uint32Array, visible: number): void {
    if (this.disposed || visible <= 0) return;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    const nextSlot = this.vboSlot ^ 1;
    const vbo = this.indexVbos[nextSlot];
    if (!vbo) return;
    this.vboSlot = nextSlot;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    // Atomic buffer orphaning + upload of only the visible prefix (zero pipeline stall).
    gl.bufferData(gl.ARRAY_BUFFER, sorted, gl.STREAM_DRAW, 0, visible);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  /** Requests the depth order for `camera` before rendering. */
  prepare(camera: PerspectiveCamera): void {
    const e = camera.viewMatrix;
    this.sorter.request([e[2]!, e[6]!, e[10]!, e[14]!]);
  }

  /** Draws all visible splats into the currently bound framebuffer/viewport. */
  render(camera: PerspectiveCamera, renderW: number, renderH: number): boolean {
    if (this.disposed || !this._hasSorted || !this.program || !this.locs || this._visibleCount <= 0) return false;
    const gl = this.gl;
    const vao = this.vaos[this.vboSlot];
    if (!vao || !this.splatTex || !this.shTex) return false;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.locs.uView, false, camera.viewMatrix);
    gl.uniformMatrix4fv(this.locs.uProj, false, camera.projectionMatrix);
    gl.uniform1f(this.locs.uNear, camera.near);
    gl.uniform2f(this.locs.uViewport, renderW, renderH);
    // Derive focal length directly from projection matrix: fx = 0.5*W*P[0], fy = 0.5*H*P[5].
    const p = camera.projectionMatrix;
    gl.uniform2f(this.locs.uFocal, 0.5 * renderW * p[0]!, 0.5 * renderH * p[5]!);
    gl.uniform1f(this.locs.uOpacity, this._opacity);
    if (this._shDegree > 0) {
      gl.uniform3f(this.locs.uCameraPos, camera.position.x, camera.position.y, camera.position.z);
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.splatTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.shTex);

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.bindVertexArray(vao);
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0, this._visibleCount);
    gl.bindVertexArray(null);
    return true;
  }

  get hasSorted(): boolean {
    return this._hasSorted;
  }

  /** Number of instances drawn after the last applied sort (behind-camera splats culled). */
  get visibleCount(): number {
    return this._visibleCount;
  }

  /** Called whenever a new depth order lands so the engine can schedule a redraw. */
  set onSortApplied(fn: (() => void) | null) {
    this.sorter.onApplied = fn;
  }

  get sortMode(): "worker" | "main-thread" {
    return this.sorter.mode;
  }

  set opacity(v: number) {
    this._opacity = v;
  }

  get opacity(): number {
    return this._opacity;
  }

  /** SH degree rendered (0 = view-independent color; 1–3 = view-dependent bands). */
  get shDegree(): number {
    return this._shDegree;
  }

  /** Rebuilds every GPU resource after `webglcontextrestored`. */
  reupload(): void {
    if (this.disposed) return;
    // Old handles belong to the lost context; drop references without calling delete* on them.
    this.program = null;
    this.locs = null;
    this.splatTex = null;
    this.shTex = null;
    this.quadVbo = null;
    this.quadEbo = null;
    this.indexVbos = [null, null];
    this.vaos = [null, null];
    this.initGpuResources(this.latestIndices, this._visibleCount);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sorter.dispose();
    this.freeGpuResources();
  }

  private freeGpuResources(): void {
    const gl = this.gl;
    if (!gl.isContextLost()) {
      if (this.vaos[0]) gl.deleteVertexArray(this.vaos[0]);
      if (this.vaos[1]) gl.deleteVertexArray(this.vaos[1]);
      if (this.indexVbos[0]) gl.deleteBuffer(this.indexVbos[0]);
      if (this.indexVbos[1]) gl.deleteBuffer(this.indexVbos[1]);
      if (this.quadVbo) gl.deleteBuffer(this.quadVbo);
      if (this.quadEbo) gl.deleteBuffer(this.quadEbo);
      if (this.splatTex) gl.deleteTexture(this.splatTex);
      if (this.shTex) gl.deleteTexture(this.shTex);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.vaos = [null, null];
    this.indexVbos = [null, null];
    this.quadVbo = null;
    this.quadEbo = null;
    this.splatTex = null;
    this.shTex = null;
    this.program = null;
    this.locs = null;
  }
}
