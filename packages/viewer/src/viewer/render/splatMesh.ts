/**
 * Three.js mesh that renders a SplatData buffer with the custom WebGL2 Gaussian shader.
 * Per-splat data lives in textures (center, 3D covariance, color, optional degree-1 SH); an instanced
 * quad attribute carries the depth-sorted splat index, re-sorted when the view changes.
 * 基于 Three.js 自研 WebGL2 高斯泼溅渲染：浮点纹理存储高斯参数 + 实例化四边形 + 深度排序。
 */
import * as THREE from "three";
import type { SplatData } from "../splat/splatData";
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

/**
 * Drops the CPU-side copy once three.js has uploaded the texture (≈52 B per splat for the
 * padded center / covariance / color arrays). The GPU copy is all the renderer needs; after a
 * WebGL context loss `SplatMesh.reupload()` rebuilds the arrays from `SplatData`.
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
  /** Degree-1 SH: 3 RGBA8 texels per splat (bands 0, 1, 2 in .rgb), or null for SH0 scenes. */
  sh1: Uint8Array | null;
  centerH: number;
  covH: number;
  shH: number;
}

function buildTextureArrays(data: SplatData): TextureArrays {
  const n = data.count;
  const centerH = Math.max(1, Math.ceil(n / TEX_WIDTH));
  const covH = Math.max(1, Math.ceil((n * 2) / TEX_WIDTH));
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
  const shH = Math.max(1, Math.ceil((n * 3) / TEX_WIDTH));
  const sh1 = data.sh1 ? buildSh1Texels(data.sh1, n, shH) : null;
  return { centers, covs, colors, sh1, centerH, covH, shH };
}

/** Spreads the 9 SH1 bytes per splat over 3 RGBA texels (texel 3i + k = band k RGB, A unused). */
function buildSh1Texels(src: Uint8Array, n: number, height: number): Uint8Array {
  const out = new Uint8Array(TEX_WIDTH * height * 4);
  for (let i = 0; i < n; i++) {
    const s = i * 9;
    const o = i * 12;
    out[o] = src[s]!; out[o + 1] = src[s + 1]!; out[o + 2] = src[s + 2]!;
    out[o + 4] = src[s + 3]!; out[o + 5] = src[s + 4]!; out[o + 6] = src[s + 5]!;
    out[o + 8] = src[s + 6]!; out[o + 9] = src[s + 7]!; out[o + 10] = src[s + 8]!;
  }
  return out;
}

/** 1×1 placeholder bound to `uSh1` for SH0 scenes (never sampled: `uHasSh1` is 0). */
function dummySh1Texture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 0]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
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
  /** `uSh1`: the real SH1 texture (`textures[3]`) or a 1×1 dummy for SH0 scenes. */
  private readonly shTexture: THREE.DataTexture;
  private readonly drawSize = new THREE.Vector2();
  private readonly sortView = new THREE.Matrix4();
  private readonly invWorld = new THREE.Matrix4();

  constructor(data: SplatData) {
    const n = data.count;
    const { centers, covs, colors, sh1, centerH, covH, shH } = buildTextureArrays(data);

    const textures = [
      dataTexture(centers, centerH, THREE.FloatType),
      dataTexture(covs, covH, THREE.FloatType),
      dataTexture(colors, centerH, THREE.UnsignedByteType),
    ];
    if (sh1) textures.push(dataTexture(sh1, shH, THREE.UnsignedByteType));
    const shTexture = sh1 ? textures[3]! : dummySh1Texture();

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
        uSh1: { value: shTexture },
        uHasSh1: { value: sh1 ? 1 : 0 },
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

  /** True when the scene carries degree-1 SH (view-dependent color). */
  get hasSh1(): boolean {
    return this.material.uniforms.uHasSh1!.value === 1;
  }

  private beforeRender(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    renderer.getDrawingBufferSize(this.drawSize);
    const u = this.material.uniforms;
    (u.uViewport!.value as THREE.Vector2).copy(this.drawSize);
    if (this.hasSh1) {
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
    const { centers, covs, colors, sh1 } = buildTextureArrays(this.data);
    const arrays = sh1 ? [centers, covs, colors, sh1] : [centers, covs, colors];
    this.textures.forEach((t, k) => {
      (t.image as { data: unknown }).data = arrays[k];
      releaseAfterUpload(t);
      t.needsUpdate = true;
    });
    if (this.shTexture !== this.textures[3]) this.shTexture.needsUpdate = true; // dummy keeps its 4 bytes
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
