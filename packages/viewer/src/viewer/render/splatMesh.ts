/**
 * Three.js mesh that renders a SplatData buffer with the custom WebGL2 Gaussian shader.
 * Per-splat data lives in textures (center, 3D covariance, color, optional SH degree 1–3 as
 * RGBA32UI); an instanced quad attribute carries the depth-sorted splat index, re-sorted when
 * the view changes.
 * 基于 Three.js 自研 WebGL2 高斯泼溅渲染：浮点纹理存储高斯参数 + 实例化四边形 + 深度排序。
 */
import * as THREE from "three";
import { shBytesPerSplat, type SplatData } from "../splat/splatData";
import { QUAD_SIGMA, splatFragmentShader, splatVertexShader, TEX_WIDTH } from "./splatShaders";
import { SplatSorter } from "./sorter";

function dataTexture(
  data: Float32Array | Uint8Array,
  height: number,
  type: THREE.TextureDataType,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, TEX_WIDTH, height, THREE.RGBAFormat, type);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  releaseAfterUpload(tex);
  return tex;
}

/** RGBA32UI texture (`usampler2D`): integer formats are never filterable, so Nearest only. */
function uintTexture(data: Uint32Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAIntegerFormat, THREE.UnsignedIntType);
  tex.internalFormat = "RGBA32UI";
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Drops the CPU-side copy once three.js has uploaded the texture (≈52 B per splat for the
 * padded center / covariance / color arrays, + 16–48 B of SH). The GPU copy is all the renderer
 * needs; after a WebGL context loss `SplatMesh.reupload()` rebuilds the arrays from `SplatData`.
 */
function releaseAfterUpload(tex: THREE.DataTexture): void {
  tex.onUpdate = () => {
    (tex.image as { data: unknown }).data = null;
  };
}

interface TextureArrays {
  centers: Float32Array;
  covs: Float32Array;
  colors: Uint8Array;
  /** SH bytes packed into RGBA32UI texels (`shDegree` texels per splat), or null for SH0. */
  sh: Uint32Array | null;
  shDegree: number;
  centerH: number;
  covH: number;
  shH: number;
}

const DEFAULT_MAX_TEXTURE_SIZE = 16384;

function buildTextureArrays(data: SplatData, maxTextureSize = DEFAULT_MAX_TEXTURE_SIZE): TextureArrays {
  const n = data.count;
  const limit = Number.isFinite(maxTextureSize) && maxTextureSize > 0 ? Math.floor(maxTextureSize) : DEFAULT_MAX_TEXTURE_SIZE;
  const centerH = Math.max(1, Math.ceil(n / TEX_WIDTH));
  const covH = Math.max(1, Math.ceil((n * 2) / TEX_WIDTH));
  if (Math.max(centerH, covH) > limit) {
    const maxSplats = Math.floor((TEX_WIDTH * limit) / 2);
    throw new Error(`ERR_LOAD_FAILED: scene has ${n.toLocaleString()} splats (texture height ${Math.max(centerH, covH)} exceeds GPU MAX_TEXTURE_SIZE ${limit}; max ~${maxSplats.toLocaleString()} splats)`);
  }
  const sourceDegree = effectiveShDegree(data);
  let degree = sourceDegree;
  while (degree > 0 && Math.max(1, Math.ceil((n * degree) / TEX_WIDTH)) > limit) {
    degree--;
  }
  if (degree < sourceDegree) {
    console.warn(`[splat-mesh] SH texture height exceeds GPU MAX_TEXTURE_SIZE (${limit}); downgrading SH degree ${sourceDegree} → ${degree}`);
  }
  const shH = degree > 0 ? Math.max(1, Math.ceil((n * degree) / TEX_WIDTH)) : 1;
  const centers = new Float32Array(TEX_WIDTH * centerH * 4);
  for (let i = 0; i < n; i++) {
    centers[i * 4] = data.centers[i * 3]!;
    centers[i * 4 + 1] = data.centers[i * 3 + 1]!;
    centers[i * 4 + 2] = data.centers[i * 3 + 2]!;
  }
  const covs = new Float32Array(TEX_WIDTH * covH * 4);
  buildCovariances(data, covs);
  const colors = new Uint8Array(TEX_WIDTH * centerH * 4);
  colors.set(data.colors.subarray(0, n * 4));
  const sh = degree > 0 ? buildShTexels(data.sh!, n, degree, shH, sourceDegree) : null;
  return { centers, covs, colors, sh, shDegree: degree, centerH, covH, shH };
}

/** SH degree actually renderable: 0 when the bands are missing or shorter than declared. */
function effectiveShDegree(data: SplatData): number {
  const d = data.shDegree;
  return d > 0 && data.sh && data.sh.length >= data.count * shBytesPerSplat(d) ? d : 0;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Packs each splat's SH block (9 / 24 / 45 bytes for degree 1 / 2 / 3) into `degree` RGBA32UI
 * texels of 16 bytes (4 bytes per uint, little-endian: block byte j sits in uint j >> 2 at bit
 * 8·(j & 3)). Degree 1 → 1 texel (16 B), 2 → 2 texels (32 B), 3 → 3 texels (48 B) per splat.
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

/** Σ = R S Sᵀ Rᵀ, written as 6 unique values (xx, xy, xz, yy | yz, zz) into two RGBA texels. */
function buildCovariances(data: SplatData, out: Float32Array): void {
  const { scales: s, rotations: q } = data;
  for (let i = 0; i < data.count; i++) {
    const w = q[i * 4]!, x = q[i * 4 + 1]!, y = q[i * 4 + 2]!, z = q[i * 4 + 3]!;
    const sx = s[i * 3]!, sy = s[i * 3 + 1]!, sz = s[i * 3 + 2]!;
    // M = R * S (column j scaled by s_j)
    const m00 = (1 - 2 * (y * y + z * z)) * sx, m01 = 2 * (x * y - w * z) * sy, m02 = 2 * (x * z + w * y) * sz;
    const m10 = 2 * (x * y + w * z) * sx, m11 = (1 - 2 * (x * x + z * z)) * sy, m12 = 2 * (y * z - w * x) * sz;
    const m20 = 2 * (x * z - w * y) * sx, m21 = 2 * (y * z + w * x) * sy, m22 = (1 - 2 * (x * x + y * y)) * sz;
    const o = i * 8;
    out[o] = m00 * m00 + m01 * m01 + m02 * m02;
    out[o + 1] = m00 * m10 + m01 * m11 + m02 * m12;
    out[o + 2] = m00 * m20 + m01 * m21 + m02 * m22;
    out[o + 3] = m10 * m10 + m11 * m11 + m12 * m12;
    out[o + 4] = m10 * m20 + m11 * m21 + m12 * m22;
    out[o + 5] = m20 * m20 + m21 * m21 + m22 * m22;
  }
}

export class SplatMesh extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  readonly data: SplatData;
  private readonly sorter: SplatSorter;
  private readonly indexAttr: THREE.InstancedBufferAttribute;
  /** Per-splat data textures (CPU copy released after upload, rebuilt by `reupload()`). */
  private readonly textures: THREE.DataTexture[];
  /** `uSh`: the real SH texture (`textures[3]`) or a 1×1 RGBA32UI dummy for SH0 scenes. */
  private readonly shTexture: THREE.DataTexture;
  private readonly drawSize = new THREE.Vector2();
  private readonly invWorld = new THREE.Matrix4();
  private readonly sortView = new THREE.Matrix4();
  private readonly maxTextureSize: number;

  constructor(data: SplatData, maxTextureSize = DEFAULT_MAX_TEXTURE_SIZE) {
    const n = data.count;
    const { centers, covs, colors, sh, shDegree, centerH, covH, shH } = buildTextureArrays(data, maxTextureSize);

    const textures = [
      dataTexture(centers, centerH, THREE.FloatType),
      dataTexture(covs, covH, THREE.FloatType),
      dataTexture(colors, centerH, THREE.UnsignedByteType),
    ];
    let shTexture: THREE.DataTexture;
    if (sh) {
      shTexture = uintTexture(sh, TEX_WIDTH, shH);
      releaseAfterUpload(shTexture);
      textures.push(shTexture);
    } else {
      shTexture = uintTexture(new Uint32Array(4), 1, 1); // keeps its 16 bytes for context restores
    }

    const geometry = new THREE.InstancedBufferGeometry();
    const k = QUAD_SIGMA;
    geometry.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-k, -k, 0, k, -k, 0, k, k, 0, -k, k, 0]), 3),
    );
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    const indices = new Float32Array(n);
    for (let i = 0; i < n; i++) indices[i] = i;
    const indexAttr = new THREE.InstancedBufferAttribute(indices, 1);
    const sortIndices = indices;
    indexAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("splatIndex", indexAttr);
    geometry.instanceCount = n;

    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: splatVertexShader,
      fragmentShader: splatFragmentShader,
      uniforms: {
        uCenters: { value: textures[0] },
        uCovariances: { value: textures[1] },
        uColors: { value: textures[2] },
        uSh: { value: shTexture },
        uShDegree: { value: sh ? shDegree : 0 },
        uColorDomain: { value: data.colorDomain === "srgb" ? 0 : 1 },
        // Camera position in the mesh's local frame (SH directions live in the stored splat frame).
        uCameraPos: { value: new THREE.Vector3() },
        uViewport: { value: new THREE.Vector2(1, 1) },
        uFocal: { value: new THREE.Vector2(1, 1) },
        uOpacity: { value: 1 },
        uAntialiased: { value: data.antialiased ? 1 : 0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });

    super(geometry, material);
    this.data = data;
    this.maxTextureSize = maxTextureSize;
    this.textures = textures;
    this.shTexture = shTexture;
    this.indexAttr = indexAttr;
    this.frustumCulled = false;
    const bounds = { center: data.bounds.center, radius: data.bounds.radius };
    // Ping-pong: the sorter hands back whichever buffer now holds the newest order and we
    // point the attribute at it (no per-frame copies); only the visible prefix is uploaded.
    this.sorter = new SplatSorter(data.centers, n, bounds, sortIndices, (sorted, visible) => {
      const attr = this.indexAttr;
      attr.array = sorted;
      attr.clearUpdateRanges();
      if (visible > 0) attr.addUpdateRange(0, visible);
      attr.needsUpdate = true;
      this.geometry.instanceCount = visible;
    });
    this.onBeforeRender = (renderer, _scene, camera) => this.beforeRender(renderer, camera);
  }

  /**
   * Requests the depth order for `camera` BEFORE renderer.render(): three.js uploads
   * attributes while building the render list, so a main-thread sort issued from
   * onBeforeRender would only show up one frame later (and cost an extra redraw).
   */
  prepare(camera: THREE.Camera): void {
    camera.updateMatrixWorld();
    this.updateMatrixWorld();
    this.sortView.multiplyMatrices(camera.matrixWorldInverse, this.matrixWorld);
    const e = this.sortView.elements;
    this.sorter.request([e[2]!, e[6]!, e[10]!, e[14]!]);
  }

  /** Number of instances drawn after the last applied sort (behind-camera splats culled). */
  get visibleCount(): number {
    return this.geometry.instanceCount;
  }

  /** Called whenever a new depth order lands so the engine can schedule a redraw. */
  set onSortApplied(fn: (() => void) | null) {
    this.sorter.onApplied = fn;
  }

  get sortMode(): "worker" | "main-thread" {
    return this.sorter.mode;
  }

  set opacity(v: number) {
    this.material.uniforms.uOpacity!.value = v;
  }

  get opacity(): number {
    return this.material.uniforms.uOpacity!.value as number;
  }

  /** SH degree rendered (0 = view-independent color; 1–3 = view-dependent bands). */
  get shDegree(): number {
    return this.material.uniforms.uShDegree!.value as number;
  }

  private beforeRender(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    renderer.getDrawingBufferSize(this.drawSize);
    const u = this.material.uniforms;
    (u.uViewport!.value as THREE.Vector2).copy(this.drawSize);
    if (this.shDegree > 0) {
      // three.js has refreshed both world matrices for this frame before onBeforeRender.
      this.invWorld.copy(this.matrixWorld).invert();
      (u.uCameraPos!.value as THREE.Vector3).setFromMatrixPosition(camera.matrixWorld).applyMatrix4(this.invWorld);
    }
    if (camera instanceof THREE.PerspectiveCamera) {
      const tanY = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
      const fy = this.drawSize.y / (2 * tanY);
      // Separate x focal: the drawing buffer may briefly lag the CSS aspect (debounced resize),
      // in which case pixels are non-square and the projected ellipses must follow suit.
      const fx = this.drawSize.x / (2 * tanY * camera.aspect);
      (u.uFocal!.value as THREE.Vector2).set(fx, fy);
    }
  }

  /** Marks GPU textures, buffers and the program dirty (used after a WebGL context restore). */
  reupload(): void {
    // The CPU copies were released after the first upload: rebuild them from SplatData.
    const { centers, covs, colors, sh } = buildTextureArrays(this.data, this.maxTextureSize);
    const arrays: Array<Float32Array | Uint8Array | Uint32Array> = sh ? [centers, covs, colors, sh] : [centers, covs, colors];
    this.textures.forEach((t, k) => {
      (t.image as { data: unknown }).data = arrays[k];
      releaseAfterUpload(t);
      t.needsUpdate = true;
    });
    if (this.shTexture !== this.textures[3]) this.shTexture.needsUpdate = true; // dummy keeps its 16 bytes
    this.indexAttr.clearUpdateRanges();
    this.indexAttr.needsUpdate = true;
    const pos = this.geometry.getAttribute("position");
    pos.needsUpdate = true;
    const index = this.geometry.getIndex();
    if (index) index.needsUpdate = true;
    this.material.needsUpdate = true;
  }

  override dispose(): void {
    this.sorter.dispose();
    for (const t of this.textures) t.dispose();
    if (this.shTexture !== this.textures[3]) this.shTexture.dispose();
    this.geometry.dispose();
    this.material.dispose();
    super.dispose();
  }
}
