/**
 * ViewerEngine — the single 3DGS viewer core shared by the Desktop Console and the
 * embedded WebView canvas. Owns renderer, camera rig, splat mesh, pins, picking & audio.
 *
 * Rendering is demand-driven: the rAF loop runs only while something changes (camera input,
 * damping, flights, fades, worker sort results, resizes, the time-sliced occlusion pass or a
 * pending resolution restore) and sleeps otherwise or while the page is hidden. The drawing
 * buffer stays at ≤ 2× DPR while frames keep up and steps down (1.75 → 1.5 → 1.25×) only when
 * the smoothed frame time stays above 22 ms; full resolution returns once the camera settles.
 * Splats accumulate in an RGBA16F target when the GPU can render to half floats (unclamped HDR
 * premultiplied blending like gsplat / Brush) and are composited by one blit; otherwise they draw
 * straight into the 8-bit canvas. A fresh space opens with a 950 ms micro-dolly; `setSway()`
 * runs a gentle showcase parallax. Both yield instantly to any pointer / wheel input.
 * 查看器内核：桌面控制台与嵌入式 WebView 共用同一套渲染/拾取/图钉/音频逻辑。
 */
import * as THREE from "three";
import { stripVaultSig } from "../api/hmac";
import type { CameraPose, LoadSpacePayload, MemoryPin, Vec3, ViewerErrorCode, ViewerMode } from "../bridge/protocol";
import { AudioController } from "./audioController";
import { CameraRig, poseIsUsable } from "./cameraRig";
import { TapDetector } from "./interaction";
import { buildPickIndex, pickSplat } from "./picking";
import { PinOverlay } from "./pinOverlay";
import { HdrCompositor } from "./render/hdrCompositor";
import { SplatMesh } from "./render/splatMesh";
import { isAbortError, loadSplatSource, type SplatSource } from "./splat/loadSplat";

export interface LoadedInfo {
  spaceId: string;
  count: number;
  format: string;
  bytes: number;
  sortMode: "worker" | "main-thread";
  loadMs: number;
}

export interface ViewerEvents {
  onLoadStart?(spaceId: string): void;
  onLoadProgress?(fraction: number | null, loaded?: number, total?: number | null): void;
  onLoaded?(info: LoadedInfo): void;
  onPinPlaced?(position: Vec3, screenPoint: { x: number; y: number }): void;
  onPinSelected?(pin: MemoryPin): void;
  onError?(code: ViewerErrorCode, message: string, recoverable: boolean): void;
  onModeChange?(mode: ViewerMode): void;
  onAudioChange?(available: boolean, playing: boolean): void;
  /** Volumetric sway switched on / off (API call, pin mode or user input). */
  onSwayChange?(on: boolean): void;
}

/**
 * Internal superset of the CONTRACTS `LoadSpacePayload`: `splatBytes` carries a binary
 * assembled by the chunked `__ksStream*` receiver (never part of the bridge wire format).
 */
export type LoadSpaceRequest = LoadSpacePayload & { splatBytes?: Uint8Array };

const VIEWPORT_BG = 0x0b0b0c;
/** Occlusion picking is indexed now, but stay conservative on gigantic scenes. */
const OCCLUSION_MAX_SPLATS = 3_000_000;
/** Pins tested per animation frame once the camera settles (never block a frame). */
const OCCLUSION_PINS_PER_FRAME = 2;
const OCCLUSION_SETTLE_MS = 220;
/** Drawing-buffer reallocation is deferred until the container stops resizing. */
const RESIZE_DEBOUNCE_MS = 120;
/** Dynamic resolution: frame-time-adaptive pixel-ratio ladder (see `updateResolution`). */
const DRS_STEPS = [2, 1.75, 1.5, 1.25] as const;
/** Smoothed frame time above this for DRS_FRAMES consecutive frames → one step down. */
const DRS_SLOW_MS = 22;
/** Smoothed frame time below this for DRS_FRAMES consecutive frames → one step up. */
const DRS_FAST_MS = 14;
const DRS_FRAMES = 3;
/** EMA weight of the newest frame interval. */
const DRS_EMA = 0.25;
/** Nominal 60 Hz frame interval (EMA seed after a pause or a resolution step). */
const DRS_NOMINAL_MS = 1000 / 60;
/** Gaps longer than this are loop wake-ups, not frame times. */
const DRS_MAX_SAMPLE_MS = 250;
/** Full resolution is restored this long after the camera stops. */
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
  private renderer: THREE.WebGLRenderer | null = null;
  /** RGBA16F accumulation + blit (falls back to direct 8-bit rendering internally). */
  private hdr: HdrCompositor | null = null;
  private _exposure = 1;
  private _pinsHidden = false;
  private readonly scene = new THREE.Scene();
  private readonly rig: CameraRig;
  private readonly pins: PinOverlay;
  private readonly taps: TapDetector;
  private readonly raycaster = new THREE.Raycaster();
  private readonly resizeObs: ResizeObserver;
  private mesh: SplatMesh | null = null;
  /** Currently mounted mesh identity (only updated once a load finishes). */
  private loaded: { spaceId: string; splatUrl: string } | null = null;
  /** Identity of an in-flight download/decode, kept separate from `loaded`. */
  private inFlightTarget: { spaceId: string; splatUrl: string; freshBinary: boolean } | null = null;
  private initialCamera: CameraPose | null = null;
  private audioKey: string | null = null;
  private _mode: ViewerMode = "orbit";
  private loadToken = 0;
  private loadAbort: AbortController | null = null;
  private raf = 0;
  private disposed = false;
  private dirty = true;
  private resizeTimer = 0;
  private sized = false;
  private pickIndexTimer = 0;
  /** Pixel ratio currently applied to the renderer, and the full-quality target. */
  private ratio = 1;
  private maxRatio = 1;
  /** Smoothed interval between consecutive rendered frames (ms). */
  private frameMs = DRS_NOMINAL_MS;
  private lastFrameAt = 0;
  private slowFrames = 0;
  private fastFrames = 0;
  private readonly onVisibility = (): void => {
    this.rig.pauseClock(); // no sway jump for the time spent hidden
    if (!document.hidden) this.invalidate();
  };
  private lastMove = 0;
  private occlusionDone = false;
  /** Pin ids still to be tested in the current time-sliced occlusion pass. */
  private occlusionQueue: string[] | null = null;
  private contextLost = false;
  private fade: { start: number; ms: number } | null = null;
  private width = 1;
  private height = 1;
  private readonly invWorld = new THREE.Matrix4();
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();

  constructor(private readonly container: HTMLElement, private readonly events: ViewerEvents = {}) {
    container.classList.add("ks-viewport");
    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: "high-performance" });
      renderer.setClearColor(VIEWPORT_BG, 1);
      this.maxRatio = this.ratio = ViewerEngine.fullRatio();
      renderer.setPixelRatio(this.ratio);
      renderer.domElement.className = "ks-canvas";
      container.appendChild(renderer.domElement);
    } catch (err) {
      console.error("[viewer] WebGL2 unavailable", err);
      renderer = null;
    }
    this.renderer = renderer;
    this.webgl2 = renderer !== null && ViewerEngine.detectWebGL2(renderer);
    const surface = renderer?.domElement ?? container;
    this.rig = new CameraRig(surface);
    this.rig.onChange = () => this.markMoved();
    this.rig.onSwayChange = (on) => {
      this.invalidate();
      this.events.onSwayChange?.(on);
    };
    if (renderer) this.hdr = new HdrCompositor(renderer, VIEWPORT_BG);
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
    this.audio.onError = (msg) => this.events.onError?.("ERR_AUDIO_PLAYBACK", msg, true);
    if (renderer) {
      renderer.domElement.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        this.contextLost = true;
        this.occlusionQueue = null;
        this.events.onError?.("ERR_WEBGL_CONTEXT_LOST", "WebGL context lost; waiting for restore", true);
      });
      // three.js re-initialises its GL state in its own (earlier) listener; we then re-upload
      // every GPU resource of the mesh and restore clear color / size.
      renderer.domElement.addEventListener("webglcontextrestored", () => this.onContextRestored());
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
    return Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
  }

  /** Schedules one animation frame unless one is pending (or the page is hidden). */
  private wake(): void {
    if (this.raf !== 0 || this.disposed || document.hidden) return;
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Marks the frame dirty and makes sure the loop is awake to draw it. */
  private invalidate(): void {
    this.dirty = true;
    this.wake();
  }

  private static detectWebGL2(renderer: THREE.WebGLRenderer): boolean {
    const caps = renderer.capabilities as { isWebGL2?: boolean };
    if (typeof caps.isWebGL2 === "boolean") return caps.isWebGL2;
    return typeof WebGL2RenderingContext !== "undefined" && renderer.getContext() instanceof WebGL2RenderingContext;
  }

  private onContextRestored(): void {
    this.contextLost = false;
    if (!this.renderer) return;
    this.renderer.setClearColor(VIEWPORT_BG, 1);
    this.hdr?.restore();
    this.applyExposure();
    this.mesh?.reupload();
    this.applySize();
    this.occlusionDone = false;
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

  /**
   * `keepView` (console): when the same space is reloaded with a new model (e.g. the final HD
   * export replacing the progressive preview), keep the current splats and camera on screen
   * until the new model is decoded, then swap without a fade. The bridge never sets it.
   */
  async loadSpace(p: LoadSpaceRequest, opts: { keepView?: boolean; rethrow?: boolean } = {}): Promise<void> {
    const freshBinary = Boolean(p.splatBase64) || Boolean(p.splatBytes);
    const splatKey = stripVaultSig(p.splatUrl);
    const sameLoaded = this.mesh !== null && this.loaded?.spaceId === p.spaceId && stripVaultSig(this.loaded.splatUrl) === splatKey && !freshBinary;
    const sameInFlight = this.inFlightTarget !== null && this.inFlightTarget.spaceId === p.spaceId && stripVaultSig(this.inFlightTarget.splatUrl) === splatKey && !freshBinary && !this.inFlightTarget.freshBinary;
    this.initialCamera = p.initialCamera;
    this.setPins(p.pins);
    this.pins.setDraft(null);
    const audioKey = `${p.spaceId}|${stripVaultSig(p.ambientAudioUrl)}|${p.ambientAudioBase64 ? p.ambientAudioBase64.length : 0}`;
    if (audioKey !== this.audioKey) {
      this.audioKey = audioKey;
      void this.loadAudio(p, audioKey);
    }
    if (sameLoaded) {
      if (this.inFlightTarget) {
        this.loadToken++;
        this.loadAbort?.abort();
        this.loadAbort = null;
        this.inFlightTarget = null;
      }
      // CONTRACTS §3.3.2 — in-place pin/camera update, geometry untouched.
      if (poseIsUsable(p.initialCamera, this.mesh!.data.bounds)) this.extendReference(p.initialCamera);
      return;
    }
    if (sameInFlight) return;
    const hotSwap = opts.keepView === true && this.mesh !== null && this.loaded?.spaceId === p.spaceId;

    const token = ++this.loadToken;
    this.loadAbort?.abort();
    const abort = new AbortController();
    this.loadAbort = abort;
    const started = performance.now();
    this.inFlightTarget = { spaceId: p.spaceId, splatUrl: splatKey, freshBinary };
    if (!hotSwap) {
      this.disposeMesh();
      this.loaded = null;
      // Until the new bounds are known, drop the previous space's distance limits so the
      // provisional pose is not clamped against the wrong radius.
      this.rig.clearSceneBounds();
      if (poseIsUsable(p.initialCamera, null)) this.rig.setPose(p.initialCamera);
    }
    this.events.onLoadStart?.(p.spaceId);
    try {
      const source: SplatSource = { url: p.splatUrl };
      if (p.splatBytes) source.bytes = p.splatBytes;
      else if (p.splatBase64) source.base64 = p.splatBase64;
      if (p.splatFormat) source.format = p.splatFormat;
      const { data, format, bytes } = await loadSplatSource(
        source,
        (loaded, total) => token === this.loadToken && this.events.onLoadProgress?.(total ? loaded / total : null, loaded, total),
        abort.signal,
      );
      if (token !== this.loadToken) return;
      if (!this.renderer) throw new Error("WebGL2 is not available on this device");
      const mesh = new SplatMesh(data, this.renderer.capabilities.maxTextureSize);
      if (hotSwap) this.disposeMesh();
      mesh.onSortApplied = () => this.invalidate();
      mesh.opacity = hotSwap ? 1 : 0;
      this.mesh = mesh;
      this.loaded = { spaceId: p.spaceId, splatUrl: splatKey };
      this.scene.add(mesh);
      const pose = this.initialCamera && poseIsUsable(this.initialCamera, data.bounds)
        ? this.initialCamera
        : CameraRig.poseForBounds(data.bounds);
      // Reference distance and bounds first, then the pose: OrbitControls clamps the distance
      // on every update().
      if (!hotSwap) this.rig.setReferenceDistance(poseDistance(pose));
      this.rig.setSceneBounds(data.bounds);
      this.pins.sceneRadius = data.bounds.radius;
      if (!hotSwap) {
        this.rig.setPose(pose);
        // Fresh space only (a keepView hot swap keeps the camera exactly where the user left it).
        this.rig.playIntro();
        this.fade = { start: performance.now(), ms: 450 };
      }
      this.markMoved();
      // The pick index (~10 ms / 500k splats) is built lazily by the first pick(); warm it
      // up off the critical path when occlusion tests will need it right away.
      if (this.pins.count > 0) this.schedulePickIndex();
      this.events.onLoaded?.({ spaceId: p.spaceId, count: data.count, format, bytes, sortMode: mesh.sortMode, loadMs: Math.round(performance.now() - started) });
    } catch (err) {
      if (token !== this.loadToken || isAbortError(err)) return;
      this.loaded = null;
      if (hotSwap) this.disposeMesh(); // same end state as a failed fresh load
      const message = err instanceof Error ? err.message : String(err);
      this.events.onError?.("ERR_LOAD_FAILED", message, true);
      if (opts.rethrow) throw err;
    } finally {
      if (this.loadAbort === abort) this.loadAbort = null;
      if (token === this.loadToken) this.inFlightTarget = null;
    }
  }

  /** Unloads the current space (geometry, pins, audio) and cancels any in-flight load. */
  clear(): void {
    this.loadToken++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.disposeMesh();
    this.loaded = null;
    this.inFlightTarget = null;
    this.initialCamera = null;
    this.fade = null;
    this.setPins([]);
    this.pins.setDraft(null);
    this.pins.setSelected(null);
    this.audioKey = null;
    this.audio.clear();
    this.events.onAudioChange?.(false, false);
    this.rig.clearSceneBounds();
    this.invalidate();
  }

  private schedulePickIndex(): void {
    const data = this.mesh?.data;
    if (!data || this.pickIndexTimer) return;
    this.pickIndexTimer = window.setTimeout(() => {
      this.pickIndexTimer = 0;
      if (this.mesh?.data === data) buildPickIndex(data);
    }, 0);
  }

  private async loadAudio(p: LoadSpacePayload, key: string): Promise<void> {
    const ok = await this.audio.load({ url: p.ambientAudioUrl ?? null, base64: p.ambientAudioBase64 ?? null });
    if (key !== this.audioKey) return; // superseded by a newer space / clear()
    this.events.onAudioChange?.(ok, false);
    if (ok && p.autoPlayAudio) await this.audio.toggle(false);
  }

  setPins(pins: MemoryPin[]): void {
    this.pins.setPins(pins);
    this.occlusionDone = false;
    this.occlusionQueue = null;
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

  /** Keeps a (new) default view inside the orbit confinement of the current space. */
  private extendReference(pose: CameraPose): void {
    this.rig.setReferenceDistance(Math.max(this.rig.referenceDistance, poseDistance(pose)));
  }

  setMode(mode: ViewerMode, resetCamera = false): void {
    this._mode = mode;
    this.container.dataset.mode = mode;
    this.syncPinVisibility();
    if (mode !== "pin") this.pins.setDraft(null);
    else {
      // Placing a pin needs a still camera: stop sway and land the opening dolly.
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
    if (this.initialCamera && poseIsUsable(this.initialCamera, bounds)) this.rig.setPose(this.initialCamera, true);
    else if (bounds) this.rig.setPose(CameraRig.poseForBounds(bounds), true);
    this.invalidate();
  }

  /** Current camera. A running opening dolly is landed first (the pose it settles on is the real one). */
  getCameraPose(): CameraPose {
    if (this.rig.introActive) this.rig.completeFlight();
    return this.rig.getPose();
  }

  /** Current camera without side effects (a running intro keeps running). For QA. */
  peekCameraPose(): CameraPose {
    return this.rig.getPose();
  }

  /**
   * Volumetric sway (gentle figure-8 showcase parallax around the current target). Ignored in
   * pin mode; switched off by any drag / pinch / wheel and by entering pin mode.
   */
  setSway(on: boolean): void {
    if (on && this._mode === "pin") return;
    this.rig.setSway(on);
    this.invalidate();
  }

  get isSwaying(): boolean {
    return this.rig.swaying;
  }

  /** True while the opening micro-dolly is running. For QA. */
  get introActive(): boolean {
    return this.rig.introActive;
  }

  /** True when splats accumulate in an RGBA16F target (false = direct 8-bit fallback). */
  get hdrActive(): boolean {
    return this.hdr?.active === true;
  }

  /** Exposure of the final composite, clamped to [EXPOSURE_MIN, EXPOSURE_MAX]; 1 = pass-through. */
  setExposure(value: number): void {
    const v = Number.isFinite(value) ? THREE.MathUtils.clamp(value, EXPOSURE_MIN, EXPOSURE_MAX) : 1;
    if (v === this._exposure) return;
    this._exposure = v;
    this.applyExposure();
    this.invalidate();
  }

  get exposure(): number {
    return this._exposure;
  }

  /** HDR path: shader uniform. 8-bit fallback: CSS brightness on the canvas (same knob, no extra pass). */
  private applyExposure(): void {
    if (!this.renderer) return;
    const v = this._exposure;
    if (this.hdr?.active) {
      this.hdr.exposure = v;
      this.renderer.domElement.style.filter = "";
    } else {
      this.renderer.domElement.style.filter = v === 1 ? "" : `brightness(${v})`;
    }
  }

  /** Hides pin markers without entering clean mode (photo viewing). */
  setPinsHidden(hidden: boolean): void {
    this._pinsHidden = hidden;
    this.syncPinVisibility();
    this.invalidate();
  }

  /** Clean mode hides pins; `pinsHidden` too, except while placing a new pin (it needs context). */
  private syncPinVisibility(): void {
    this.pins.setVisible(this._mode === "pin" || (this._mode !== "clean" && !this._pinsHidden));
  }

  get pinsHidden(): boolean {
    return this._pinsHidden;
  }

  /**
   * Flies to a pin. `gentle` keeps about the current distance (used for canvas clicks);
   * `offsetPx` keeps the pin that many CSS px left of centre, clear of a right-side sheet.
   */
  focusPin(id: string, opts: { gentle?: boolean; offsetPx?: number } = {}): void {
    const pin = this.pins.getPin(id);
    if (!pin) return;
    this.pins.setSelected(id);
    const shift = opts.offsetPx ? THREE.MathUtils.clamp(opts.offsetPx / (this.width / 2), -0.8, 0.8) : 0;
    this.rig.focus(pin.position, { gentle: opts.gentle === true, screenShiftX: shift });
    this.invalidate();
  }

  async toggleAudio(muted?: boolean, volume?: number): Promise<void> {
    await this.audio.toggle(muted, volume);
  }

  /**
   * Casts a world-space segment against the splats, transforming it into the mesh's local
   * frame first (identity today, but correct if the mesh is ever moved / scaled).
   */
  private castWorld(origin: THREE.Vector3, target: THREE.Vector3 | null, dir: THREE.Vector3 | null): { point: Vec3; t: number; far: number } | null {
    const mesh = this.mesh;
    if (!mesh) return null;
    mesh.updateMatrixWorld();
    const identity = mesh.matrixWorld.equals(IDENTITY);
    const o = this.tmpA.copy(origin);
    const end = this.tmpB;
    if (target) end.copy(target);
    else end.copy(origin).add(dir!);
    if (!identity) {
      this.invWorld.copy(mesh.matrixWorld).invert();
      o.applyMatrix4(this.invWorld);
      end.applyMatrix4(this.invWorld);
    }
    const d: Vec3 = [end.x - o.x, end.y - o.y, end.z - o.z];
    const far = target ? Math.hypot(d[0], d[1], d[2]) : Infinity;
    const near = this.rig.camera.near;
    const hit = pickSplat(mesh.data, [o.x, o.y, o.z], d, target ? { far, near } : { near });
    if (!hit) return null;
    let point = hit.point;
    if (!identity) {
      const w = new THREE.Vector3(...point).applyMatrix4(mesh.matrixWorld);
      point = [w.x, w.y, w.z];
    }
    return { point, t: hit.t, far };
  }

  /** Ray-casts from a canvas-local CSS pixel against the loaded splats. */
  pick(x: number, y: number): Vec3 | null {
    if (!this.mesh) return null;
    const ndc = new THREE.Vector2((x / this.width) * 2 - 1, -(y / this.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.rig.camera);
    const { origin, direction } = this.raycaster.ray;
    const hit = this.castWorld(origin, null, direction);
    return hit ? hit.point.map((v) => Math.round(v * 10000) / 10000) as Vec3 : null;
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

  private markMoved(): void {
    this.lastMove = performance.now();
    this.occlusionDone = false;
    this.occlusionQueue = null; // camera moving: abandon the current occlusion pass
    this.invalidate();
  }

  /**
   * Layout size changes apply to the camera / pin projection immediately, but the WebGL
   * drawing buffer is only reallocated once resizing pauses (a 280 ms sidebar transition
   * used to cost ~17 framebuffer reallocations). The canvas is CSS-sized at 100% meanwhile.
   */
  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    const ratio = ViewerEngine.fullRatio();
    if (this.sized && w === this.width && h === this.height && ratio === this.maxRatio) return;
    this.width = w;
    this.height = h;
    this.maxRatio = ratio;
    this.rig.setAspect(w / h);
    window.clearTimeout(this.resizeTimer);
    if (!this.sized) this.applySize();
    else this.resizeTimer = window.setTimeout(() => this.applySize(), RESIZE_DEBOUNCE_MS);
    this.invalidate();
  }

  private applySize(): void {
    this.resizeTimer = 0;
    this.sized = true;
    if (!this.renderer) return;
    this.renderer.setPixelRatio(this.ratio);
    this.renderer.setSize(this.width, this.height, false);
    this.invalidate();
  }

  /**
   * Frame-time-adaptive resolution. Interaction stays at the full crisp ratio (≤ 2× DPR) while
   * frames keep up; only when the smoothed frame time exceeds DRS_SLOW_MS for DRS_FRAMES frames
   * does the ratio step down one rung (2 → 1.75 → 1.5 → 1.25), and it steps back up after
   * DRS_FRAMES frames under DRS_FAST_MS. Once the camera settles the full ratio returns at once.
   */
  private updateResolution(now: number): void {
    if (!this.renderer || this.contextLost) return;
    const ladder = this.ratioLadder();
    let rung = ladder.findIndex((r) => r <= this.ratio + 1e-6);
    if (rung < 0) rung = 0;
    const settled = !this.rig.animating && now - this.lastMove >= DRS_SETTLE_MS;
    let next = rung;
    if (settled) {
      next = 0;
      this.slowFrames = this.fastFrames = 0;
    } else if (this.frameMs > DRS_SLOW_MS) {
      this.fastFrames = 0;
      if (++this.slowFrames >= DRS_FRAMES) next = Math.min(ladder.length - 1, rung + 1);
    } else if (this.frameMs < DRS_FAST_MS) {
      this.slowFrames = 0;
      if (++this.fastFrames >= DRS_FRAMES) next = Math.max(0, rung - 1);
    } else {
      this.slowFrames = this.fastFrames = 0;
    }
    const want = ladder[next]!;
    if (want === this.ratio) return;
    this.ratio = want;
    this.renderer.setPixelRatio(want);
    // A step (and the buffer reallocation it causes) restarts the measurement.
    this.slowFrames = this.fastFrames = 0;
    this.frameMs = DRS_NOMINAL_MS;
    this.dirty = true;
  }

  /** Full ratio first, then every DRS step below it (a 1× display has nothing to drop). */
  private ratioLadder(): number[] {
    const top = this.maxRatio;
    return [top, ...DRS_STEPS.filter((s) => s < top - 1e-6)];
  }

  /** Feeds the frame-time EMA from consecutive rendered frames (pauses are ignored). */
  private sampleFrame(now: number): void {
    const dt = now - this.lastFrameAt;
    if (this.lastFrameAt > 0 && dt > 0 && dt < DRS_MAX_SAMPLE_MS) this.frameMs += (dt - this.frameMs) * DRS_EMA;
    this.lastFrameAt = now;
  }

  /** Current pixel ratio and smoothed frame time. For QA. */
  get resolution(): { ratio: number; maxRatio: number; frameMs: number } {
    return { ratio: this.ratio, maxRatio: this.maxRatio, frameMs: Math.round(this.frameMs * 10) / 10 };
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    if (this.disposed || document.hidden) {
      this.lastFrameAt = 0;
      this.rig.pauseClock();
      return; // visibilitychange wakes us up again
    }
    if (this.rig.update(now)) this.markMoved();
    if (this.fade && this.mesh) {
      const t = Math.max(0, Math.min(1, (now - this.fade.start) / this.fade.ms));
      this.mesh.opacity = t;
      if (t >= 1) this.fade = null;
      this.dirty = true;
    }
    this.updateResolution(now);
    if (this.dirty && this.renderer && !this.contextLost) {
      this.dirty = false;
      this.sampleFrame(now);
      // Sort before render so a main-thread sort lands in this very frame.
      this.mesh?.prepare(this.rig.camera);
      if (this.hdr) this.hdr.render(this.scene, this.rig.camera);
      else this.renderer.render(this.scene, this.rig.camera);
      // Project pins BEFORE occlusion tests so newly added / synced pins get `onscreen=true`.
      this.pins.update(this.rig.camera, this.width, this.height);
    } else {
      this.lastFrameAt = 0; // idle frame: the next rendered frame starts a fresh interval
    }
    if (!this.occlusionDone && now - this.lastMove > OCCLUSION_SETTLE_MS) {
      if (this.stepOcclusion()) this.pins.update(this.rig.camera, this.width, this.height);
    }
    // Keep ticking only while something is still in motion; otherwise sleep until woken.
    if (this.contextLost) return;
    if (this.rig.animating || this.fade !== null || !this.occlusionDone || this.ratio !== this.maxRatio || (this.dirty && this.renderer)) this.wake();
  };

  /** True while an animation frame is scheduled (false = render loop asleep). For QA. */
  get loopActive(): boolean {
    return this.raf !== 0;
  }

  /**
   * After the camera settles, dim pins hidden behind splat surfaces. Time-sliced: at most
   * OCCLUSION_PINS_PER_FRAME rays per frame; any camera movement cancels the pass.
   */
  private stepOcclusion(): boolean {
    const mesh = this.mesh;
    if (!mesh || mesh.data.count > OCCLUSION_MAX_SPLATS || this.contextLost) {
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
      // Offscreen / behind-camera pins are invisible anyway: no ray needed (re-tested once
      // a camera move brings them back, since any movement restarts the pass).
      if (!pin || !this.pins.isOnscreen(id)) continue;
      casts++;
      const target = new THREE.Vector3(...pin.position);
      const hit = this.castWorld(cam, target, null);
      const dist = hit?.far ?? cam.distanceTo(target);
      const occluded = hit !== null && hit.t < dist - Math.max(0.08, dist * 0.06);
      changed = this.pins.setOccluded(id, occluded) || changed;
    }
    if (queue.length === 0) {
      this.occlusionQueue = null;
      this.occlusionDone = true;
    }
    if (changed) this.dirty = true;
    return changed;
  }

  private disposeMesh(): void {
    this.occlusionQueue = null;
    window.clearTimeout(this.pickIndexTimer);
    this.pickIndexTimer = 0;
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.mesh = null;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.clearTimeout(this.resizeTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.loadToken++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.resizeObs.disconnect();
    this.taps.dispose();
    this.disposeMesh();
    this.pins.dispose();
    this.rig.dispose();
    this.audio.dispose();
    this.hdr?.dispose();
    this.hdr = null;
    this.renderer?.dispose();
    this.renderer?.domElement.remove();
  }
}

const IDENTITY = new THREE.Matrix4();
