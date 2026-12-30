/**
 * ViewerEngine — the single Pure Native WebGL2 3DGS viewer core shared by the Desktop Console
 * and the embedded WebView canvas (zero Three.js dependency).
 *
 * - Demand-driven rAF loop: sleeps completely when idle (one-shot timers for occlusion / DRS
 *   settle instead of spinning empty rAF frames).
 * - Zero-reallocation sub-viewport RGBA16F HDR accumulation + hardware LINEAR upscaling during
 *   Dynamic Resolution Scaling (DRS), guided by EXT_disjoint_timer_query_webgl2 when available
 *   or adaptive vsync-aware frame budgets (clean 60 Hz recovery).
 * - Off-thread SPZ/PLY/SPLAT decoding + 16-bit cache-friendly radix sort (zero first-frame flash).
 * 纯原生 WebGL2 查看器内核：桌面控制台与嵌入式 WebView 共用；零空闲 rAF、零重分配子视口 HDR DRS。
 */
import { deviceBudget } from "./splat/splatData";
import { stripVaultSig } from "../api/hmac";
import type { CameraPose, LoadSpacePayload, MemoryPin, Vec3, ViewerErrorCode, ViewerMode } from "../bridge/protocol";
import { AudioController } from "./audioController";
import { CameraRig, cameraForPose, openingPose, poseIsUsable } from "./cameraRig";
import { TapDetector } from "./interaction";
import { clamp, V3 } from "./math";
import { buildPickIndex, pickSplat } from "./picking";
import { PinOverlay } from "./pinOverlay";
import { HdrCompositor } from "./render/hdrCompositor";
import { SplatMesh } from "./render/splatMesh";
import { isAbortError, loadSplatSource, type SplatSource } from "./splat/loadSplat";

export interface LoadedInfo {
  spaceId: string;
  requestId?: string;
  count: number;
  format: string;
  bytes: number;
  sortMode: "worker" | "main-thread";
  loadMs: number;
}

export interface ViewerEvents {
  onLoadStart?(spaceId: string): void;
  onLoadProgress?(fraction: number | null, loaded?: number, total?: number | null, requestId?: string): void;
  onLoaded?(info: LoadedInfo): void;
  onFirstFrame?(info: LoadedInfo): void;
  onClear?(): void;
  onPinPlaced?(position: Vec3, screenPoint: { x: number; y: number }): void;
  onPinSelected?(pin: MemoryPin): void;
  onError?(code: ViewerErrorCode, message: string, recoverable: boolean, requestId?: string): void;
  onModeChange?(mode: ViewerMode): void;
  onAudioChange?(available: boolean, playing: boolean): void;
  /** Volumetric sway switched on / off (API call, pin mode or user input). */
  onSwayChange?(on: boolean): void;
}

/**
 * Internal superset of the CONTRACTS `LoadSpacePayload`: `splatBytes` carries a binary
 * assembled by the chunked `__ksStream*` receiver (never part of the bridge wire format).
 */
export type LoadSpaceRequest = LoadSpacePayload & { splatBytes?: Uint8Array; coordinateFrame?: string | null };
type SceneAudio = Pick<LoadSpacePayload, "spaceId" | "ambientAudioUrl" | "ambientAudioBase64" | "autoPlayAudio">;

interface DisjointTimerQueryExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

const VIEWPORT_BG = 0x0b0b0c;
const OCCLUSION_MAX_SPLATS = 3_000_000;
const OCCLUSION_PINS_PER_FRAME = 2;
const OCCLUSION_SETTLE_MS = 220;
const RESIZE_DEBOUNCE_MS = 120;
/** Scale from this device's actual ceiling, including pixel-capped tablets and 1x phones. */
export const resolutionSteps = (top: number): readonly number[] => [top, top * 0.875, top * 0.75, top * 0.625];
const DRS_SLOW_MS = 22;
const DRS_FAST_MS = 14;
const DRS_FRAMES = 3;
const DRS_RECOVERY_FRAMES = 12;
const DRS_EMA = 0.25;
const DRS_NOMINAL_MS = 1000 / 60;
const DRS_MAX_SAMPLE_MS = 250;
const DRS_SETTLE_MS = 150;
const MAX_PIXEL_RATIO = 2;
/** Exposure range of the HDR composite (1 = exact pass-through). */
export const EXPOSURE_MIN = 0.5;
export const EXPOSURE_MAX = 2;

const poseDistance = (p: CameraPose): number =>
  Math.hypot(p.position[0] - p.target[0], p.position[1] - p.target[1], p.position[2] - p.target[2]);

export class ViewerEngine {
  readonly webgl2: boolean;
  readonly audio = new AudioController();
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private maxTextureSize = 16384;
  /** RGBA16F accumulation + zero-realloc sub-viewport blit (falls back to 8-bit internally). */
  private hdr: HdrCompositor | null = null;
  /** Optional EXT_disjoint_timer_query_webgl2 for true GPU frame-time DRS. */
  private timerExt: DisjointTimerQueryExt | null = null;
  private timerQueries: WebGLQuery[] = [];
  private hasGpuTimer = false;
  /** Estimated display vsync interval (ms), adapted from observed rAF cadence for 60/120Hz DRS. */
  private vsyncMs = DRS_NOMINAL_MS;

  private _exposure = 1;
  private _pinsHidden = false;
  private readonly rig: CameraRig;
  private readonly pins: PinOverlay;
  private readonly taps: TapDetector;
  private readonly resizeObs: ResizeObserver;
  private mesh: SplatMesh | null = null;
  /** Currently mounted mesh identity (only updated once a load finishes). */
  private loaded: { spaceId: string; splatUrl: string; info: LoadedInfo } | null = null;
  /** Identity of an in-flight download/decode, kept separate from `loaded`. */
  private inFlightTarget: { spaceId: string; splatUrl: string; frame: string | null } | null = null;
  private pendingPayload: LoadSpaceRequest | null = null;
  private awaitingFrame: SplatMesh | null = null;
  private currentFrame?: string | null;
  private initialCamera: CameraPose | null = null;
  private audioKey: string | null = null;
  private pendingAudio: SceneAudio | null = null;
  private _mode: ViewerMode = "orbit";
  private loadToken = 0;
  private loadAbort: AbortController | null = null;
  private raf = 0;
  private disposed = false;
  private dirty = true;
  private resizeTimer = 0;
  private occlusionTimer = 0;
  private drsRestoreTimer = 0;
  private pickIndexTimer = 0;
  private pendingPickIndex = false;
  private sized = false;
  /** Pixel ratio currently applied to rendering, and the full-quality target. */
  private ratio = 1;
  private maxRatio = 1;
  private ladder = resolutionSteps(1);
  /** Smoothed GPU or frame interval (ms). */
  private frameMs = DRS_NOMINAL_MS;
  private lastFrameAt = 0;
  private slowFrames = 0;
  private fastFrames = 0;
  private lastMove = 0;
  private occlusionDone = true;
  private occlusionQueue: string[] | null = null;
  private contextLost = false;
  private fade: { start: number; ms: number } | null = null;
  private pendingFade = false;
  private width = 1;
  private height = 1;
  private readonly tmpA = new V3();
  private readonly tmpB = new V3();

  private readonly onVisibility = (): void => {
    this.rig.pauseClock();
    if (!document.hidden) this.invalidate();
  };

  private readonly onContextLost = (e: Event): void => {
    e.preventDefault();
    this.contextLost = true;
    this.occlusionQueue = null;
    this.timerQueries.length = 0;
    this.events.onError?.("ERR_WEBGL_CONTEXT_LOST", "WebGL context lost; waiting for restore", true);
  };

  private readonly onContextRestoredListener = (): void => {
    this.onContextRestored();
  };

  constructor(private readonly container: HTMLElement, private readonly events: ViewerEvents = {}) {
    container.classList.add("ks-viewport");
    let canvas: HTMLCanvasElement | null = null;
    let gl: WebGL2RenderingContext | null = null;
    try {
      canvas = document.createElement("canvas");
      canvas.className = "ks-canvas";
      gl = canvas.getContext("webgl2", {
        antialias: false,
        alpha: false,
        depth: false,
        stencil: false,
        powerPreference: "high-performance",
        preserveDrawingBuffer: false,
      });
      if (gl) {
        this.maxRatio = this.ratio = ViewerEngine.fullRatio();
        this.maxTextureSize = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 16384;
        container.appendChild(canvas);
      } else {
        canvas = null;
      }
    } catch (err) {
      console.error("[viewer] WebGL2 unavailable", err);
      canvas = null;
      gl = null;
    }
    this.canvas = canvas;
    this.gl = gl;
    this.webgl2 = gl !== null;

    const surface = canvas ?? container;
    this.rig = new CameraRig(surface);
    this.rig.onChange = () => this.markMoved();
    this.rig.onSwayChange = (on) => {
      this.invalidate();
      this.events.onSwayChange?.(on);
    };
    if (gl) {
      this.hdr = new HdrCompositor(gl, VIEWPORT_BG);
      this.timerExt = gl.getExtension("EXT_disjoint_timer_query_webgl2") as DisjointTimerQueryExt | null;
    }
    this.pins = new PinOverlay(container, (pin) => {
      this.pins.setSelected(pin.id);
      this.invalidate();
      this.events.onPinSelected?.(pin);
    });
    this.taps = new TapDetector(surface, {
      onPointerDown: () => {
        this.rig.cancelFlight();
        this.audio.unlock();
        this.invalidate();
      },
      onTap: (x, y) => this.handleTap(x, y),
      onDoubleTap: (x, y) => this.handleDoubleTap(x, y),
    });
    this.audio.onStateChange = (playing) => this.events.onAudioChange?.(this.audio.available, playing);
    this.audio.onError = (msg) => {
      if (!this.audio.available) {
        this.audioKey = null;
        this.events.onAudioChange?.(false, false);
      }
      this.events.onError?.("ERR_AUDIO_PLAYBACK", msg, true);
    };
    if (canvas) {
      canvas.addEventListener("webglcontextlost", this.onContextLost);
      canvas.addEventListener("webglcontextrestored", this.onContextRestoredListener);
    } else {
      this.events.onError?.("ERR_LOAD_FAILED", "WebGL2 is not available on this device", false);
    }
    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    document.addEventListener("visibilitychange", this.onVisibility);
    this.wake();
  }

  private static fullRatio(): number {
    const limit = deviceBudget();
    return Math.min(window.devicePixelRatio || 1, !limit ? MAX_PIXEL_RATIO : limit.maxPoints <= 250000 ? 1 : 1.5);
  }

  private wake(): void {
    if (this.raf !== 0 || this.disposed || document.hidden) return;
    this.raf = requestAnimationFrame(this.tick);
  }

  private invalidate(): void {
    this.dirty = true;
    this.wake();
  }

  private onContextRestored(): void {
    if (this.disposed || !this.gl) return;
    this.contextLost = false;
    this.timerQueries.length = 0;
    this.hasGpuTimer = false;
    this.timerExt = this.gl.getExtension("EXT_disjoint_timer_query_webgl2") as DisjointTimerQueryExt | null;
    this.hdr?.restore();
    this.applyExposure();
    this.mesh?.reupload();
    this.applySize();
    this.occlusionDone = this.pins.count === 0 || !this.pins.visible;
    this.invalidate();
  }

  get mode(): ViewerMode {
    return this._mode;
  }

  get loadedSpaceId(): string | null {
    return this.mesh ? (this.loaded?.spaceId ?? null) : null;
  }

  get splatCount(): number {
    return this.mesh?.data.count ?? 0;
  }

  async loadSpace(p: LoadSpaceRequest, opts: { keepView?: boolean; rethrow?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    const binary = Boolean(p.splatBase64 || p.splatBytes);
    const splatUrl = stripVaultSig(p.splatUrl);
    const frame = p.coordinateFrame ?? null;
    const pending = this.inFlightTarget;
    if (!binary && pending?.spaceId === p.spaceId && pending.splatUrl === splatUrl && pending.frame === frame) {
      // Pin/audio updates can arrive while a transferred byte buffer is being
      // decoded. Keep that decode alive and apply the newest metadata at commit.
      this.pendingPayload = p;
      return;
    }
    if (!binary && this.mesh && this.loaded?.spaceId === p.spaceId &&
        this.loaded.splatUrl === splatUrl && frame === (this.currentFrame ?? null)) {
      if (pending) {
        this.loadToken++;
        this.loadAbort?.abort();
        this.loadAbort = null;
        this.inFlightTarget = this.pendingPayload = null;
      }
      this.initialCamera = p.initialCamera;
      this.setPins(p.pins);
      if (poseIsUsable(p.initialCamera, this.mesh.data.bounds)) this.extendReference(p.initialCamera);
      if (this.awaitingFrame) this.queueAudio(p);
      else this.syncAudio(p);
      // Restore a previously mounted generation after a failed/cancelled swap.
      // A new host request for cached geometry deserves its own completion.
      const info = this.loaded.info;
      if (pending || !p.requestId || p.requestId !== info.requestId) {
        this.loaded.info = { ...info, requestId: p.requestId };
        this.events.onLoaded?.(this.loaded.info);
        if (!this.awaitingFrame && !this.contextLost) this.events.onFirstFrame?.(this.loaded.info);
      }
      return;
    }

    const token = ++this.loadToken;
    this.loadAbort?.abort();
    const abort = new AbortController();
    this.loadAbort = abort;
    const started = performance.now();
    this.inFlightTarget = { spaceId: p.spaceId, splatUrl, frame };
    this.pendingPayload = p;
    const hotSwap = opts.keepView === true && this.mesh !== null && this.loaded?.spaceId === p.spaceId;
    const resetView = !hotSwap || frame !== (this.currentFrame ?? null);
    if (!hotSwap) {
      this.disposeMesh();
      this.loaded = null;
      this.initialCamera = null;
      this.setPins([]);
      this.pins.setDraft(null);
      this.audioKey = null;
      this.audio.clear();
      this.events.onAudioChange?.(false, false);
      this.rig.clearSceneBounds();
    }
    this.events.onLoadStart?.(p.spaceId);
    let staged: SplatMesh | null = null;
    try {
      const gl = this.gl;
      if (!gl) throw new Error("WebGL2 is not available on this device");
      const source: SplatSource = { url: p.splatUrl };
      if (p.splatBytes) source.bytes = p.splatBytes;
      else if (p.splatBase64) source.base64 = p.splatBase64;
      if (p.splatFormat) source.format = p.splatFormat;
      const { data, format, bytes } = await loadSplatSource(
        source,
        (loaded, total) => {
          if (token === this.loadToken) {
            this.events.onLoadProgress?.(total ? loaded / total : null, loaded, total, this.pendingPayload?.requestId);
          }
        },
        abort.signal,
      );
      if (token !== this.loadToken) return;
      if (gl.isContextLost()) throw new Error("图形上下文暂不可用");
      // Errors from an earlier draw do not belong to the candidate. Drain only
      // before allocation, so allocation/upload errors stay visible to validation.
      for (let n = 0; n < 8 && gl.getError() !== gl.NO_ERROR; n++) { /* previous errors */ }
      const mesh = staged = new SplatMesh(gl, data, this.maxTextureSize);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("模型纹理上传失败，请尝试更小的模型");
      const pose = openingPose(this.pendingPayload.initialCamera, data.bounds);
      if (hotSwap) {
        // Camera coordinates are part of the generation. Sorting a new frame
        // from the old viewpoint can cull every splat before the validation draw.
        const camera = resetView
          ? cameraForPose(pose, data.bounds, this.rig.camera.aspect)
          : this.rig.camera;
        mesh.prepare(camera);
        if (!mesh.hasSorted) {
          await new Promise<void>((resolve) => {
            const done = () => {
              abort.signal.removeEventListener("abort", done);
              mesh.onSortApplied = null;
              resolve();
            };
            abort.signal.addEventListener("abort", done, { once: true });
            // The sorter's watchdog computes a synchronous order if the worker stalls.
            mesh.onSortApplied = done;
          });
        }
        if (token !== this.loadToken) return;
        if (!mesh.hasSorted || gl.isContextLost()) throw new Error("模型尚未就绪，保留原模型");
        gl.colorMask(false, false, false, false);
        try {
          if (!mesh.render(camera, gl.drawingBufferWidth, gl.drawingBufferHeight)) {
            throw new Error("当前视角无法显示新模型，已保留原模型");
          }
        } finally {
          gl.colorMask(true, true, true, true);
        }
        if (gl.getError() !== gl.NO_ERROR) throw new Error("新模型绘制失败，已保留原模型");
        this.disposeMesh();
      }

      const next = this.pendingPayload;
      this.initialCamera = next.initialCamera;
      this.pins.setDraft(null);
      this.setPins(next.pins);
      this.queueAudio(next);
      mesh.onSortApplied = () => {
        if (this.mesh !== mesh) return;
        if (this.pendingFade && mesh.hasSorted) {
          this.pendingFade = false;
          this.fade = { start: performance.now(), ms: 450 };
        }
        this.invalidate();
      };
      mesh.opacity = hotSwap ? 1 : 0;
      this.mesh = mesh;
      staged = null;
      const info: LoadedInfo = {
        spaceId: next.spaceId,
        requestId: next.requestId,
        count: data.count,
        format,
        bytes,
        sortMode: mesh.sortMode,
        loadMs: Math.round(performance.now() - started),
      };
      this.loaded = { spaceId: next.spaceId, splatUrl, info };
      this.currentFrame = frame;
      if (resetView) this.rig.setReferenceDistance(poseDistance(pose));
      this.rig.setSceneBounds(data.bounds);
      this.pins.sceneRadius = data.bounds.radius;
      if (resetView) this.rig.setPose(pose);
      if (!hotSwap) this.rig.playIntro();
      mesh.prepare(this.rig.camera);
      if (!hotSwap) {
        this.pendingFade = !mesh.hasSorted;
        this.fade = mesh.hasSorted ? { start: performance.now(), ms: 450 } : null;
      }
      this.markMoved();
      this.pendingPickIndex = this.pins.count > 0;
      if (this.pendingPickIndex && !this.rig.introActive && !this.fade && !this.pendingFade) this.schedulePickIndex();
      this.awaitingFrame = mesh;
      this.events.onLoaded?.(info);
    } catch (err) {
      if (token !== this.loadToken || isAbortError(err)) return;
      if (!hotSwap) {
        this.disposeMesh();
        this.loaded = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.events.onError?.("ERR_LOAD_FAILED", message, this.webgl2, this.pendingPayload?.requestId);
      if (opts.rethrow) throw err;
    } finally {
      staged?.dispose();
      if (this.loadAbort === abort) this.loadAbort = null;
      if (token === this.loadToken) {
        this.inFlightTarget = null;
        this.pendingPayload = null;
      }
    }
  }

  /** Unloads the current space (geometry, pins, audio), stops sway, and cancels any in-flight load. */
  clear(): void {
    this.loadToken++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.setSway(false);
    this.disposeMesh();
    this.loaded = null;
    this.inFlightTarget = null;
    this.pendingPayload = null;
    this.initialCamera = null;
    this.fade = null;
    this.pendingFade = false;
    this.pendingPickIndex = false;
    this.setPins([]);
    this.pins.setDraft(null);
    this.pins.setSelected(null);
    this.audioKey = null;
    this.audio.clear();
    this.events.onAudioChange?.(false, false);
    this.rig.clearSceneBounds();
    this.events.onClear?.();
    this.invalidate();
  }

  private schedulePickIndex(): void {
    const data = this.mesh?.data;
    if (!data || this.pickIndexTimer) return;
    this.pendingPickIndex = false;
    this.pickIndexTimer = window.setTimeout(() => {
      this.pickIndexTimer = 0;
      if (this.mesh?.data === data) buildPickIndex(data);
    }, 0);
  }

  private queueAudio({ spaceId, ambientAudioUrl, ambientAudioBase64, autoPlayAudio }: SceneAudio): void {
    // Do not keep a source model's base64 or detached bytes alive just for its soundtrack.
    this.pendingAudio = { spaceId, ambientAudioUrl, ambientAudioBase64, autoPlayAudio };
  }

  private syncAudio(p: SceneAudio): void {
    const key = `${p.spaceId}|${stripVaultSig(p.ambientAudioUrl)}|${p.ambientAudioBase64 ?? ""}`;
    if (key === this.audioKey) return;
    this.audioKey = key;
    void this.loadAudio(p, key).catch((error: unknown) => {
      if (key !== this.audioKey) return;
      this.audioKey = null;
      this.events.onAudioChange?.(false, false);
      this.events.onError?.("ERR_AUDIO_PLAYBACK", String(error), true);
    });
  }

  private async loadAudio(p: SceneAudio, key: string): Promise<void> {
    const ok = await this.audio.load({ url: p.ambientAudioUrl ?? null, base64: p.ambientAudioBase64 ?? null });
    if (key !== this.audioKey) return;
    // If loading an explicit audio source failed, reset audioKey so reloading the space retries.
    if (!ok && (p.ambientAudioUrl || p.ambientAudioBase64)) this.audioKey = null;
    this.events.onAudioChange?.(ok, false);
    if (ok && p.autoPlayAudio) await this.audio.toggle(false);
  }

  setPins(pins: MemoryPin[]): void {
    this.pins.setPins(pins);
    this.occlusionQueue = null;
    window.clearTimeout(this.occlusionTimer);
    this.occlusionTimer = 0;
    this.occlusionDone = this.pins.count === 0 || !this.pins.visible;
    if (!this.occlusionDone) this.scheduleOcclusionTimer(OCCLUSION_SETTLE_MS);
    this.invalidate();
  }

  setSelectedPin(id: string | null): void {
    this.pins.setSelected(id);
    this.invalidate();
  }

  setDraftPin(position: Vec3 | null): void {
    this.pins.setDraft(position);
    this.invalidate();
  }

  setInitialCamera(pose: CameraPose): void {
    this.initialCamera = pose;
    if (this.mesh) this.extendReference(pose);
  }

  private extendReference(pose: CameraPose): void {
    this.rig.setReferenceDistance(Math.max(this.rig.referenceDistance, poseDistance(pose)));
  }

  setMode(mode: ViewerMode, resetCamera = false): void {
    this._mode = mode;
    this.container.dataset.mode = mode;
    this.syncPinVisibility();
    if (mode !== "pin") this.pins.setDraft(null);
    else {
      this.rig.setSway(false);
      if (this.rig.introActive) this.rig.completeFlight();
      this.schedulePickIndex();
    }
    if (resetCamera) this.resetCamera();
    this.invalidate();
    this.events.onModeChange?.(mode);
  }

  resetCamera(): void {
    const bounds = this.mesh?.data.bounds ?? null;
    if (bounds) this.rig.setPose(this.initialCamera
      ? openingPose(this.initialCamera, bounds)
      : CameraRig.poseForBounds(bounds), true);
    this.invalidate();
  }

  getCameraPose(): CameraPose {
    if (this.rig.introActive) this.rig.completeFlight();
    return this.rig.getPose();
  }

  peekCameraPose(): CameraPose {
    return this.rig.getPose();
  }

  setSway(on: boolean): void {
    if (on && this._mode === "pin") return;
    this.rig.setSway(on);
    this.invalidate();
  }

  get isSwaying(): boolean {
    return this.rig.swaying;
  }

  get introActive(): boolean {
    return this.rig.introActive;
  }

  get hdrActive(): boolean {
    return this.hdr?.active === true;
  }

  setExposure(value: number): void {
    const v = Number.isFinite(value) ? clamp(value, EXPOSURE_MIN, EXPOSURE_MAX) : 1;
    if (v === this._exposure) return;
    this._exposure = v;
    this.applyExposure();
    this.invalidate();
  }

  get exposure(): number {
    return this._exposure;
  }

  private applyExposure(): void {
    if (!this.canvas) return;
    const v = this._exposure;
    if (this.hdr?.active) {
      this.hdr.exposure = v;
      this.canvas.style.filter = "";
    } else {
      this.canvas.style.filter = v === 1 ? "" : `brightness(${v})`;
    }
  }

  setPinsHidden(hidden: boolean): void {
    this._pinsHidden = hidden;
    this.syncPinVisibility();
    this.invalidate();
  }

  private syncPinVisibility(): void {
    const visible = this._mode === "pin" || (this._mode !== "clean" && !this._pinsHidden);
    this.pins.setVisible(visible);
    if (!visible || this.pins.count === 0) {
      this.occlusionDone = true;
      this.occlusionQueue = null;
      window.clearTimeout(this.occlusionTimer);
      this.occlusionTimer = 0;
    } else {
      this.occlusionDone = false;
      this.scheduleOcclusionTimer(OCCLUSION_SETTLE_MS);
    }
  }

  get pinsHidden(): boolean {
    return this._pinsHidden;
  }

  focusPin(id: string, opts: { gentle?: boolean; offsetPx?: number } = {}): void {
    const pin = this.pins.getPin(id);
    if (!pin) return;
    this.pins.setSelected(id);
    const shift = opts.offsetPx ? clamp(opts.offsetPx / (this.width / 2), -0.8, 0.8) : 0;
    this.rig.focus(pin.position, { gentle: opts.gentle === true, screenShiftX: shift });
    this.invalidate();
  }

  async toggleAudio(muted?: boolean, volume?: number): Promise<void> {
    await this.audio.toggle(muted, volume);
  }

  /** Ray-casts from a canvas-local CSS pixel against the loaded splats. */
  pick(x: number, y: number): Vec3 | null {
    const mesh = this.mesh;
    if (!mesh) return null;
    const ndcX = (x / this.width) * 2 - 1;
    const ndcY = -(y / this.height) * 2 + 1;
    this.rig.camera.unprojectRay(ndcX, ndcY, this.tmpA, this.tmpB);
    const hit = pickSplat(
      mesh.data,
      [this.tmpA.x, this.tmpA.y, this.tmpA.z],
      [this.tmpB.x, this.tmpB.y, this.tmpB.z],
      { near: this.rig.camera.near },
    );
    return hit ? (hit.point.map((v) => Math.round(v * 10000) / 10000) as Vec3) : null;
  }

  private handleTap(x: number, y: number): void {
    if (this._mode !== "pin" || !this.mesh) return;
    const point = this.pick(x, y);
    if (!point) {
      this.pins.ripple(x, y, "miss");
      this.events.onError?.("ERR_NO_SURFACE_HIT", "请点击实体物体表面放置记忆 (no splat surface under the tap)", true);
      return;
    }
    this.pins.ripple(x, y, "hit");
    this.pins.setDraft(point);
    this.invalidate();
    this.events.onPinPlaced?.(point, { x: Math.round(x), y: Math.round(y) });
  }

  private handleDoubleTap(x: number, y: number): void {
    if (this._mode === "pin") return;
    const point = this.pick(x, y);
    if (point) {
      this.rig.flyTo(point);
      this.invalidate();
    }
  }

  private scheduleOcclusionTimer(delayMs: number): void {
    if (this.disposed || this.occlusionDone) return;
    window.clearTimeout(this.occlusionTimer);
    this.occlusionTimer = window.setTimeout(() => {
      this.occlusionTimer = 0;
      if (!this.disposed && !this.occlusionDone && !this.contextLost) this.wake();
    }, Math.max(0, delayMs));
  }

  private scheduleDrsRestoreTimer(delayMs: number): void {
    if (this.disposed || this.ratio === this.maxRatio) return;
    window.clearTimeout(this.drsRestoreTimer);
    this.drsRestoreTimer = window.setTimeout(() => {
      this.drsRestoreTimer = 0;
      if (!this.disposed && this.ratio !== this.maxRatio && !this.contextLost) this.wake();
    }, Math.max(0, delayMs));
  }

  private markMoved(): void {
    this.lastMove = performance.now();
    this.occlusionQueue = null;
    window.clearTimeout(this.occlusionTimer);
    this.occlusionTimer = 0;
    window.clearTimeout(this.drsRestoreTimer);
    this.drsRestoreTimer = 0;
    // Skip occlusion work completely when there are no visible pins.
    this.occlusionDone = this.pins.count === 0 || !this.pins.visible;
    this.invalidate();
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    const budget = deviceBudget();
    const pixels = !budget ? Infinity : budget.maxPoints <= 250000 ? 1_200_000 : 2_500_000;
    const ratio = Math.min(ViewerEngine.fullRatio(),Math.sqrt(pixels/(w*h)));
    if (this.sized && w === this.width && h === this.height && ratio === this.maxRatio) return;
    this.width = w;
    this.height = h;
    this.maxRatio = ratio;
    this.ladder = resolutionSteps(ratio);
    this.ratio = ratio;
    this.slowFrames = this.fastFrames = 0;
    this.rig.setAspect(w / h);
    window.clearTimeout(this.resizeTimer);
    if (!this.sized) this.applySize();
    else this.resizeTimer = window.setTimeout(() => this.applySize(), RESIZE_DEBOUNCE_MS);
    this.invalidate();
  }

  private applySize(): void {
    this.resizeTimer = 0;
    this.sized = true;
    if (!this.canvas || !this.gl) return;
    // In HDR mode, canvas & FBO stay fixed at maxRatio so DRS never reallocates buffers.
    const backingRatio = this.hdr?.active ? this.maxRatio : this.ratio;
    const bw = Math.max(1, Math.round(this.width * backingRatio));
    const bh = Math.max(1, Math.round(this.height * backingRatio));
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    this.hdr?.resize(bw, bh);
    this.invalidate();
  }

  private pollGpuTimers(): void {
    const gl = this.gl;
    const ext = this.timerExt;
    if (!gl || !ext || this.timerQueries.length === 0) return;
    while (this.timerQueries.length > 0) {
      const q = this.timerQueries[0]!;
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      this.timerQueries.shift();
      const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      gl.deleteQuery(q);
      if (!disjoint && Number.isFinite(ns) && ns > 0) {
        const gpuMs = ns / 1e6;
        if (!this.hasGpuTimer) {
          this.hasGpuTimer = true;
          this.frameMs = gpuMs;
        } else {
          this.frameMs += (gpuMs - this.frameMs) * DRS_EMA;
        }
      }
    }
  }

  private updateResolution(now: number): void {
    if (!this.gl || this.contextLost) return;
    const ladder = this.ladder;
    let rung = ladder.findIndex((r) => r <= this.ratio + 1e-6);
    if (rung < 0) rung = 0;
    const settled = !this.rig.animating && now - this.lastMove >= DRS_SETTLE_MS;
    // 60 Hz recovery fix: when no GPU timer query is available, scale the fast threshold
    // above the detected vsync cadence (~16.67 ms on 60 Hz) so smooth 60 Hz frames recover.
    const fastMs = this.hasGpuTimer
      ? Math.min(DRS_FAST_MS, this.vsyncMs * 0.72)
      : Math.min(DRS_SLOW_MS - 2, Math.max(DRS_FAST_MS, this.vsyncMs * 1.08));
    let next = rung;
    if (settled) {
      next = 0;
      this.slowFrames = this.fastFrames = 0;
    } else if (this.frameMs > DRS_SLOW_MS) {
      this.fastFrames = 0;
      if (++this.slowFrames >= DRS_FRAMES) next = Math.min(ladder.length - 1, rung + 1);
    } else if (this.frameMs < fastMs) {
      this.slowFrames = 0;
      if (++this.fastFrames >= DRS_RECOVERY_FRAMES) next = Math.max(0, rung - 1);
    } else {
      this.slowFrames = this.fastFrames = 0;
    }
    const want = ladder[next]!;
    if (want === this.ratio) return;
    this.ratio = want;
    // Zero-reallocation DRS when HDR FBO is active; only 8-bit fallback resizes the canvas.
    if (!this.hdr?.active && this.canvas) {
      const bw = Math.max(1, Math.round(this.width * want));
      const bh = Math.max(1, Math.round(this.height * want));
      if (this.canvas.width !== bw || this.canvas.height !== bh) {
        this.canvas.width = bw;
        this.canvas.height = bh;
      }
    }
    this.slowFrames = this.fastFrames = 0;
    this.frameMs = this.hasGpuTimer ? this.vsyncMs * 0.6 : this.vsyncMs;
    this.dirty = true;
  }

  private sampleFrame(now: number): void {
    const dt = now - this.lastFrameAt;
    if (this.lastFrameAt > 0 && dt > 0 && dt < DRS_MAX_SAMPLE_MS) {
      // Track fastest steady frame interval as a proxy for display vsync (e.g. 8.3ms or 16.7ms).
      if (dt >= 4 && dt < this.vsyncMs) this.vsyncMs = dt;
      else if (dt >= 4 && dt <= 17.5) this.vsyncMs += (dt - this.vsyncMs) * 0.05;
      if (!this.hasGpuTimer) this.frameMs += (dt - this.frameMs) * DRS_EMA;
    }
    this.lastFrameAt = now;
  }

  get resolution(): { ratio: number; maxRatio: number; frameMs: number } {
    return { ratio: this.ratio, maxRatio: this.maxRatio, frameMs: Math.round(this.frameMs * 10) / 10 };
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    if (this.disposed || document.hidden) {
      this.lastFrameAt = 0;
      this.rig.pauseClock();
      return;
    }
    this.pollGpuTimers();
    if (this.rig.update(now)) this.markMoved();
    if (this.fade && this.mesh) {
      const t = Math.max(0, Math.min(1, (now - this.fade.start) / this.fade.ms));
      this.mesh.opacity = t;
      if (t >= 1) this.fade = null;
      this.dirty = true;
    }
    // Warm the pick index once intro & fade have finished so first-frame animation stays silky.
    if (this.pendingPickIndex && !this.rig.introActive && !this.fade && !this.pendingFade) {
      this.schedulePickIndex();
    }

    this.updateResolution(now);
    if (this.dirty && this.gl && !this.contextLost) {
      this.dirty = false;
      this.sampleFrame(now);
      const mesh = this.mesh;
      if (mesh) mesh.prepare(this.rig.camera);
      const drsScale = this.maxRatio > 0 ? this.ratio / this.maxRatio : 1;

      const ext = this.timerExt;
      let query: WebGLQuery | null = null;
      if (ext && this.timerQueries.length < 4) {
        query = this.gl.createQuery();
        if (query) this.gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      }

      let drewModel = false;
      const draw = (renderW: number, renderH: number): void => {
        if (mesh && mesh.hasSorted && !this.pendingFade) {
          drewModel = mesh.render(this.rig.camera, renderW, renderH);
        }
      };
      if (this.hdr) this.hdr.render(draw, drsScale);
      else {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
        gl.clearColor(((VIEWPORT_BG >> 16) & 0xff) / 255, ((VIEWPORT_BG >> 8) & 0xff) / 255, (VIEWPORT_BG & 0xff) / 255, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        draw(gl.drawingBufferWidth, gl.drawingBufferHeight);
      }

      if (ext && query) {
        this.gl.endQuery(ext.TIME_ELAPSED_EXT);
        this.timerQueries.push(query);
      }
      if (mesh && this.awaitingFrame === mesh && this.loaded && drewModel &&
          mesh.opacity >= 1 / 255 && !this.gl.isContextLost()) {
        this.awaitingFrame = null;
        const info = this.loaded.info;
        if (this.gl.getError() === this.gl.NO_ERROR) {
          if (this.pendingAudio) this.syncAudio(this.pendingAudio);
          this.pendingAudio = null;
          this.events.onFirstFrame?.(info);
        } else {
          this.disposeMesh();
          this.loaded = null;
          this.events.onError?.("ERR_LOAD_FAILED", "首帧绘制失败，请降低模型精度", true, info.requestId);
        }
      }
      this.pins.update(this.rig.camera, this.width, this.height);
    } else {
      this.lastFrameAt = 0;
    }

    // Time-sliced pin occlusion (runs only after camera settles; never sets this.dirty!).
    if (!this.occlusionDone && now - this.lastMove >= OCCLUSION_SETTLE_MS) {
      if (this.stepOcclusion()) this.pins.update(this.rig.camera, this.width, this.height);
    }

    if (this.contextLost) return;
    // Stay in rAF only while actively animating, fading, mid-occlusion-slice, or dirty.
    // Otherwise sleep completely and rely on one-shot timers for settle delays (zero idle rAF).
    const needNextFrame =
      this.rig.animating
      || this.fade !== null
      || (this.dirty && this.gl !== null)
      || (this.occlusionQueue !== null && !this.occlusionDone);
    if (needNextFrame) {
      this.wake();
    } else {
      if (!this.occlusionDone && this.occlusionTimer === 0) {
        this.scheduleOcclusionTimer(OCCLUSION_SETTLE_MS - (now - this.lastMove));
      }
      if (this.ratio !== this.maxRatio && this.drsRestoreTimer === 0) {
        this.scheduleDrsRestoreTimer(DRS_SETTLE_MS - (now - this.lastMove));
      }
    }
  };

  get loopActive(): boolean {
    return this.raf !== 0;
  }

  /**
   * After the camera settles, dim pins hidden behind splat surfaces. Time-sliced: at most
   * OCCLUSION_PINS_PER_FRAME rays per frame; updates DOM pin styles only (never triggers GPU redraw).
   */
  private stepOcclusion(): boolean {
    const mesh = this.mesh;
    if (!mesh || this.pins.count === 0 || !this.pins.visible || mesh.data.count > OCCLUSION_MAX_SPLATS || this.contextLost) {
      this.occlusionQueue = null;
      this.occlusionDone = true;
      return false;
    }
    if (!this.occlusionQueue) this.occlusionQueue = this.pins.pinIds();
    const queue = this.occlusionQueue;
    const cam = this.rig.camera.position;
    let changed = false;
    let casts = 0;
    while (casts < OCCLUSION_PINS_PER_FRAME && queue.length > 0) {
      const id = queue.shift()!;
      const pin = this.pins.getPin(id);
      if (!pin || !this.pins.isOnscreen(id)) continue;
      casts++;
      const [px, py, pz] = pin.position;
      const dx = px - cam.x;
      const dy = py - cam.y;
      const dz = pz - cam.z;
      const dist = Math.hypot(dx, dy, dz);
      const hit = pickSplat(mesh.data, [cam.x, cam.y, cam.z], [dx, dy, dz], { near: this.rig.camera.near, far: dist });
      const occluded = hit !== null && hit.t < dist - Math.max(0.08, dist * 0.06);
      changed = this.pins.setOccluded(id, occluded) || changed;
    }
    if (queue.length === 0) {
      this.occlusionQueue = null;
      this.occlusionDone = true;
    }
    return changed;
  }

  private disposeMesh(): void {
    this.awaitingFrame = null;
    this.occlusionQueue = null;
    window.clearTimeout(this.pickIndexTimer);
    this.pickIndexTimer = 0;
    this.fade = null;
    this.pendingFade = false;
    this.pendingAudio = null;
    if (!this.mesh) return;
    this.mesh.dispose();
    this.mesh = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.clearTimeout(this.resizeTimer);
    window.clearTimeout(this.occlusionTimer);
    window.clearTimeout(this.drsRestoreTimer);
    window.clearTimeout(this.pickIndexTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.canvas) {
      this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
      this.canvas.removeEventListener("webglcontextrestored", this.onContextRestoredListener);
    }
    this.loadToken++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.audioKey = null;
    this.resizeObs.disconnect();
    this.taps.dispose();
    this.disposeMesh();
    this.pins.dispose();
    this.rig.dispose();
    this.audio.dispose();
    if (this.gl && !this.gl.isContextLost()) {
      for (const q of this.timerQueries) this.gl.deleteQuery(q);
    }
    this.timerQueries.length = 0;
    this.hdr?.dispose();
    this.hdr = null;
    if (this.gl && !this.gl.isContextLost()) {
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.canvas?.remove();
    this.canvas = null;
    this.gl = null;
  }
}
