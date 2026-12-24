/**
 * Pure Native WebGL2 RGBA16F offscreen accumulation + zero-reallocation sub-viewport DRS blit.
 *
 * When the GPU supports rendering to half-float color attachments (`EXT_color_buffer_float` or
 * `EXT_color_buffer_half_float`), an RGBA16F FBO is allocated ONCE at the full drawing-buffer
 * size (`fboW × fboH`, updated only on debounced container resize). During Dynamic Resolution
 * Scaling (DRS), splats render into the sub-rectangle `gl.viewport(0, 0, renderW, renderH)` and
 * the blit shader upscales `[0..renderW/fboW, 0..renderH/fboH]` smoothly with hardware `LINEAR`
 * filtering (`RGBA16F` is texture-filterable in WebGL2 core) — ZERO FBO or swapchain reallocations!
 * Without half-float FBO support, falls back cleanly to direct 8-bit rendering onto the canvas.
 * 纯原生 WebGL2 HDR 离屏累积 + 零重分配子视口 DRS 线性上采样合成。
 */
import { createProgram } from "./splatShaders";

const blitVertexShader = `#version 300 es
out vec2 vUv;
void main() {
  // Fullscreen triangle via gl_VertexID (zero VBO required).
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const blitFragmentShader = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D uScene;
uniform vec3 uBackground;
uniform float uExposure;
uniform vec2 uUvScale;
uniform vec2 uUvMin;
uniform vec2 uUvMax;

in vec2 vUv;
layout(location = 0) out vec4 fragColor;

void main() {
  vec2 uv = clamp(vUv * uUvScale, uUvMin, uUvMax);
  vec4 c = texture(uScene, uv);
  float coverage = clamp(c.a, 0.0, 1.0);
  fragColor = vec4(clamp(c.rgb * uExposure + uBackground * (1.0 - coverage), 0.0, 1.0), 1.0);
}
`;

interface BlitLocs {
  uScene: WebGLUniformLocation | null;
  uBackground: WebGLUniformLocation | null;
  uExposure: WebGLUniformLocation | null;
  uUvScale: WebGLUniformLocation | null;
  uUvMin: WebGLUniformLocation | null;
  uUvMax: WebGLUniformLocation | null;
}

export class HdrCompositor {
  private readonly bg: [number, number, number];
  private fbo: WebGLFramebuffer | null = null;
  private tex: WebGLTexture | null = null;
  private program: WebGLProgram | null = null;
  private locs: BlitLocs | null = null;
  private emptyVao: WebGLVertexArrayObject | null = null;
  private fboW = 0;
  private fboH = 0;
  private _exposure = 1;
  private _active = false;

  /** `background` is the display (sRGB-encoded) viewport color, e.g. 0x0b0b0c. */
  constructor(private readonly gl: WebGL2RenderingContext, background: number) {
    this.bg = [
      ((background >> 16) & 0xff) / 255,
      ((background >> 8) & 0xff) / 255,
      (background & 0xff) / 255,
    ];
    this.init();
  }

  /** True when splats are accumulated in RGBA16F (false = direct 8-bit fallback). */
  get active(): boolean {
    return this._active;
  }

  set exposure(v: number) {
    this._exposure = v;
  }

  get exposure(): number {
    return this._exposure;
  }

  private init(): void {
    const gl = this.gl;
    this._active = false;
    const ext = gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float");
    if (!ext) return;

    const w = Math.max(1, gl.drawingBufferWidth);
    const h = Math.max(1, gl.drawingBufferHeight);
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    const vao = gl.createVertexArray();
    if (!tex || !fbo || !vao) {
      if (tex) gl.deleteTexture(tex);
      if (fbo) gl.deleteFramebuffer(fbo);
      if (vao) gl.deleteVertexArray(vao);
      return;
    }

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (!complete) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      gl.deleteVertexArray(vao);
      console.warn("[viewer] RGBA16F render target incomplete; using direct 8-bit rendering");
      return;
    }

    let program: WebGLProgram;
    try {
      program = createProgram(gl, blitVertexShader, blitFragmentShader);
    } catch (err) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      gl.deleteVertexArray(vao);
      console.warn("[viewer] HDR blit shader compile failed; using direct 8-bit rendering", err);
      return;
    }

    this.fbo = fbo;
    this.tex = tex;
    this.emptyVao = vao;
    this.program = program;
    this.locs = {
      uScene: gl.getUniformLocation(program, "uScene"),
      uBackground: gl.getUniformLocation(program, "uBackground"),
      uExposure: gl.getUniformLocation(program, "uExposure"),
      uUvScale: gl.getUniformLocation(program, "uUvScale"),
      uUvMin: gl.getUniformLocation(program, "uUvMin"),
      uUvMax: gl.getUniformLocation(program, "uUvMax"),
    };
    this.fboW = w;
    this.fboH = h;
    this._active = true;
  }

  /** Resizes the backing RGBA16F texture (called only when full drawing buffer size changes, NOT during DRS). */
  resize(width: number, height: number): void {
    const w = Math.max(1, width | 0);
    const h = Math.max(1, height | 0);
    if (!this._active || !this.tex || (w === this.fboW && h === this.fboH)) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.fboW = w;
    this.fboH = h;
  }

  /**
   * Executes `drawScene(renderW, renderH)` into the HDR sub-rect (when active) or directly onto
   * the 8-bit canvas (fallback), then composites the result onto the full canvas.
   */
  render(drawScene: (renderW: number, renderH: number) => void, drsScale = 1): void {
    const gl = this.gl;
    const canvasW = Math.max(1, gl.drawingBufferWidth);
    const canvasH = Math.max(1, gl.drawingBufferHeight);

    if (!this._active || !this.fbo || !this.tex || !this.program || !this.locs || !this.emptyVao) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvasW, canvasH);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(this.bg[0], this.bg[1], this.bg[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      drawScene(canvasW, canvasH);
      return;
    }

    if (this.fboW !== canvasW || this.fboH !== canvasH) this.resize(canvasW, canvasH);

    const scale = Math.min(1, Math.max(0.25, drsScale));
    const renderW = Math.max(1, Math.min(this.fboW, Math.round(this.fboW * scale)));
    const renderH = Math.max(1, Math.min(this.fboH, Math.round(this.fboH * scale)));

    // 1. Accumulate unclamped premultiplied splats in RGBA16F sub-rect [0..renderW, 0..renderH].
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, renderW, renderH);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, renderW, renderH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);

    drawScene(renderW, renderH);

    // 2. Blit & composite sub-rect onto the full canvas with hardware linear filtering.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvasW, canvasH);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.locs.uScene, 0);
    gl.uniform3f(this.locs.uBackground, this.bg[0], this.bg[1], this.bg[2]);
    gl.uniform1f(this.locs.uExposure, this._exposure);
    gl.uniform2f(this.locs.uUvScale, renderW / this.fboW, renderH / this.fboH);
    gl.uniform2f(this.locs.uUvMin, 0.5 / this.fboW, 0.5 / this.fboH);
    gl.uniform2f(this.locs.uUvMax, (renderW - 0.5) / this.fboW, (renderH - 0.5) / this.fboH);

    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  /** Re-creates GPU resources after `webglcontextrestored`. */
  restore(): void {
    this.fbo = null;
    this.tex = null;
    this.program = null;
    this.locs = null;
    this.emptyVao = null;
    this.fboW = 0;
    this.fboH = 0;
    this.init();
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl.isContextLost()) {
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      if (this.tex) gl.deleteTexture(this.tex);
      if (this.emptyVao) gl.deleteVertexArray(this.emptyVao);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.fbo = null;
    this.tex = null;
    this.emptyVao = null;
    this.program = null;
    this.locs = null;
    this._active = false;
  }
}
