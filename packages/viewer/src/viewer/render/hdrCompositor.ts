/**
 * RGBA16F offscreen accumulation + fullscreen-triangle blit.
 *
 * In an 8-bit drawing buffer every premultiplied splat contribution above 1.0 is clamped before
 * blending, the running sum is re-quantised to 8 bits after every splat, and dark gradients band.
 * When the GPU can render to half-float textures (WebGL2 + EXT_color_buffer_float or
 * EXT_color_buffer_half_float, and the framebuffer really is complete) the splats are accumulated
 * unclamped into an RGBA16F target cleared to transparent black, exactly like gsplat / Brush,
 * and one blit composites `C · exposure + background · (1 − A)` and clamps to [0, 1] once.
 * Without half-float FBO support the engine keeps rendering straight to the canvas.
 * HDR 半精度离屏累积 + 全屏三角形合成；不支持时自动回退到 8 位直接渲染。
 */
import * as THREE from "three";

const blitVertexShader = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const blitFragmentShader = /* glsl */ `
precision highp float;
precision highp sampler2D;

uniform sampler2D uScene;
uniform vec3 uBackground;
uniform float uExposure;

layout(location = 0) out vec4 fragColor;

void main() {
  // Same size as the drawing buffer: fetch the exact texel (no filtering, no UV rounding).
  vec4 c = texelFetch(uScene, ivec2(gl_FragCoord.xy), 0);
  float coverage = clamp(c.a, 0.0, 1.0);
  fragColor = vec4(clamp(c.rgb * uExposure + uBackground * (1.0 - coverage), 0.0, 1.0), 1.0);
}
`;

export class HdrCompositor {
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private readonly size = new THREE.Vector2();
  private readonly clearTmp = new THREE.Color();
  private readonly background: THREE.Color;

  /** `background` is the display (sRGB-encoded) viewport color, e.g. 0x0b0b0c. */
  constructor(private readonly renderer: THREE.WebGLRenderer, background: number) {
    this.background = new THREE.Color().setHex(background, THREE.NoColorSpace);
    this.geometry = new THREE.BufferGeometry();
    // One triangle covering the whole clip square (no diagonal seam, fewer fragments than a quad).
    this.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: blitVertexShader,
      fragmentShader: blitFragmentShader,
      uniforms: {
        uScene: { value: null },
        uBackground: { value: new THREE.Vector3(this.background.r, this.background.g, this.background.b) },
        uExposure: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
    });
    const quad = new THREE.Mesh(this.geometry, this.material);
    quad.frustumCulled = false;
    this.scene.add(quad);
    this.target = this.createTarget();
  }

  /** True when splats are accumulated in RGBA16F (false = direct 8-bit fallback). */
  get active(): boolean {
    return this.target !== null;
  }

  set exposure(v: number) {
    this.material.uniforms.uExposure!.value = v;
  }

  get exposure(): number {
    return this.material.uniforms.uExposure!.value as number;
  }

  private static supported(renderer: THREE.WebGLRenderer): boolean {
    const gl = renderer.getContext();
    if (typeof WebGL2RenderingContext === "undefined" || !(gl instanceof WebGL2RenderingContext)) return false;
    const ext = renderer.extensions;
    return ext.has("EXT_color_buffer_float") || ext.has("EXT_color_buffer_half_float");
  }

  /** Creates the half-float target and proves it is framebuffer-complete; null = fallback. */
  private createTarget(): THREE.WebGLRenderTarget | null {
    const r = this.renderer;
    if (!HdrCompositor.supported(r)) return null;
    r.getDrawingBufferSize(this.size);
    const target = new THREE.WebGLRenderTarget(Math.max(1, this.size.x), Math.max(1, this.size.y), {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
    });
    let complete = false;
    try {
      const previous = r.getRenderTarget();
      r.setRenderTarget(target);
      const gl = r.getContext();
      complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      r.setRenderTarget(previous);
    } catch {
      complete = false;
    }
    if (!complete) {
      target.dispose();
      console.warn("[viewer] RGBA16F render target incomplete; using direct 8-bit rendering");
      return null;
    }
    return target;
  }

  /** Renders `scene` into the HDR target and composites it onto the canvas. */
  render(scene: THREE.Scene, camera: THREE.Camera): void {
    const r = this.renderer;
    const target = this.target;
    if (!target) {
      r.render(scene, camera);
      return;
    }
    // Tracks every drawing-buffer change (debounced resize, DPR change, dynamic resolution).
    r.getDrawingBufferSize(this.size);
    if (target.width !== this.size.x || target.height !== this.size.y) target.setSize(this.size.x, this.size.y);
    const clear = this.clearTmp;
    r.getClearColor(clear);
    const clearAlpha = r.getClearAlpha();
    r.setRenderTarget(target);
    r.setClearColor(0x000000, 0);
    r.render(scene, camera);
    r.setRenderTarget(null);
    r.setClearColor(clear, clearAlpha);
    this.material.uniforms.uScene!.value = target.texture;
    r.render(this.scene, this.camera);
  }

  /**
   * After `webglcontextrestored` three.js has rebuilt its GL state from scratch: the old target's
   * GPU objects belong to the lost context, so drop it (never dispose it through the new state)
   * and re-detect support on the restored context.
   */
  restore(): void {
    this.target = this.createTarget();
    this.material.needsUpdate = true;
  }

  dispose(): void {
    this.target?.dispose();
    this.target = null;
    this.material.dispose();
    this.geometry.dispose();
  }
}
