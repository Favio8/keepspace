/**
 * Custom Native CameraRig (zero Three.js / OrbitControls) with frame-rate-independent exponential
 * damping, tactile 1-finger orbit, 2-finger simultaneous pinch+pan, right-drag screen-space pan,
 * wheel zoom-to-cursor, smooth spherical flights, opening micro-dolly and volumetric sway.
 *
 * Any pointer down or wheel on the canvas cancels a running flight / intro and switches sway off
 * immediately, with zero residual momentum jump.
 * 原生相机与轨道控制：帧率无关指数阻尼、单指旋转、双指同步缩放平移、光标缩放、平滑飞行与空间微动。
 */
import type { CameraPose, Vec3 } from "../bridge/protocol";
import { clamp, degToRad, PerspectiveCamera, Quat, Spherical, V3 } from "./math";
import type { SplatBounds } from "./splat/splatData";

interface Flight {
  fromTarget: V3;
  toTarget: V3;
  from: Spherical;
  to: Spherical;
  unYup: Quat;
  fromFov: number;
  toFov: number;
  toPos: V3;
  start: number;
  duration: number;
  easing: (t: number) => number;
  intro: boolean;
}

interface SwayState {
  base: Spherical;
  unYup: Quat;
  t: number;
  last: number;
}

/** Opening micro-dolly: start 5% further out and 2.5° to the side, glide in over 950 ms. */
export const INTRO_MS = 950;
const INTRO_PULLBACK = 1.05;
const INTRO_SIDE_DEG = 2.5;
/** Sway: figure-8 parallax (azimuth sin ωt, elevation sin 2ωt), 9 s period, 1.4 s fade-in. */
export const SWAY_AZIMUTH_DEG = 4.5;
export const SWAY_ELEVATION_DEG = 1.5;
export const SWAY_PERIOD_MS = 9000;
const SWAY_RAMP_MS = 1400;
const SWAY_GAP_MS = 1000;
const SWAY_NOMINAL_STEP_MS = 1000 / 60;

/** Frame-rate-independent damping rate: 1 - exp(-5.33 / 60) ≈ 0.085 (matches OrbitControls @ 60 Hz). */
const DAMP_LAMBDA = 5.33;
const ROTATE_SPEED = 0.7;
const PAN_SPEED = 0.8;
const ZOOM_SPEED = 0.9;
const DAMP_MAX_DT = 0.1;

const Y_UP = new V3(0, 1, 0);
const offsetTmp = new V3();
const rightTmp = new V3();
const upTmp = new V3();
const fwdTmp = new V3();
const rayOriginTmp = new V3();
const rayDirTmp = new V3();
const sphTmp = new Spherical();

/** Honour the OS "reduce motion" setting: camera moves become instant cuts. */
export function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);
const smoothstep = (t: number): number => t * t * (3 - 2 * t);
const v3 = (v: Vec3): V3 => new V3(v[0], v[1], v[2]);
const round = (x: number): number => Math.round(x * 10000) / 10000;
const arr = (v: V3): Vec3 => [round(v.x), round(v.y), round(v.z)];
const dist3 = (a: Vec3, b: readonly number[]): number => Math.hypot(a[0] - b[0]!, a[1] - b[1]!, a[2] - b[2]!);

/** Vertical FOV range accepted from a stored pose (real capture cameras sit around 35–65°). */
const POSE_FOV_MIN = 10;
const POSE_FOV_MAX = 120;

export function poseIsUsable(pose: CameraPose, bounds: SplatBounds | null): boolean {
  const all = [...pose.position, ...pose.target, ...pose.up, pose.fov];
  if (!all.every(Number.isFinite)) return false;
  if (pose.fov < POSE_FOV_MIN || pose.fov > POSE_FOV_MAX) return false;
  const dist = dist3(pose.position, pose.target);
  if (dist <= 1e-3) return false;
  const up = Math.hypot(pose.up[0], pose.up[1], pose.up[2]);
  if (up < 1e-6) return false;
  const dot = ((pose.target[0] - pose.position[0]) * pose.up[0] + (pose.target[1] - pose.position[1]) * pose.up[1]
    + (pose.target[2] - pose.position[2]) * pose.up[2]) / (dist * up);
  if (Math.abs(dot) > 0.999999) return false;
  if (!bounds) return true;
  const r = bounds.radius;
  if (dist3(pose.target, bounds.center) > Math.max(r * 3.5, 4.0)) return false;
  if (dist3(pose.position, bounds.center) > Math.max(r * 10.0, 25.0)) return false;
  return true;
}

function minOrbitDistance(radius: number): number {
  return Math.min(0.15, Math.max(0.01, radius * 0.005));
}

function setClipping(camera: PerspectiveCamera, radius: number): void {
  camera.near = Math.min(0.05, Math.max(0.005, radius * 0.001));
  camera.far = Math.max(100, radius * 60);
  camera.updateProjectionMatrix();
}

/** A detached camera to sort and validate an incoming model before swapping the live rig. */
export function cameraForPose(pose: CameraPose, bounds: SplatBounds, aspect: number): PerspectiveCamera {
  const camera = new PerspectiveCamera(pose.fov, aspect);
  setClipping(camera, bounds.radius);
  const target = v3(pose.target);
  const offset = v3(pose.position).sub(target);
  const min = minOrbitDistance(bounds.radius);
  if (offset.length() < min) offset.normalize().scale(min);
  camera.position.copy(target).add(offset);
  camera.up.copy(v3(pose.up).normalize());
  camera.lookAt(target);
  return camera;
}

/** A persisted camera can be finite yet point completely away from the cloud. */
export function openingPose(pose: CameraPose, bounds: SplatBounds): CameraPose {
  if (poseIsUsable(pose, bounds)) {
    const dir = v3(pose.target).sub(v3(pose.position)).normalize();
    // The box support point maximises depth along the view direction.
    const farthest = [dir.x, dir.y, dir.z].reduce((sum, d, i) =>
      sum + d * ((d < 0 ? bounds.min : bounds.max)[i]! - pose.position[i]!), 0);
    if (farthest > Math.min(0.05, Math.max(0.005, bounds.radius * 0.001))) return pose;
  }
  return CameraRig.poseForBounds(bounds);
}

type DragMode = "none" | "orbit" | "pan" | "dolly" | "touch2";

export class CameraRig {
  readonly camera: PerspectiveCamera;
  readonly target = new V3(0, 0, 0);
  /** Fired on every user-driven camera change. */
  onChange: (() => void) | null = null;
  /** Fired whenever sway is switched on or off (by API or by user input). */
  onSwayChange: ((on: boolean) => void) | null = null;

  private flight: Flight | null = null;
  private sceneRadius = 2;
  private hasBounds = false;
  private refDistance = 0;
  private minDistance = 0;
  private maxDistance = Infinity;
  private swayOn = false;
  private sway: SwayState | null = null;

  // Cached up-alignment quaternions (updated in-place by ensureUp, zero rebuild flicker).
  private readonly yUp = new Quat();
  private readonly unYup = new Quat();

  // Damped deltas (in up-aligned spherical coordinates + world pan offset).
  private dTheta = 0;
  private dPhi = 0;
  private dLogScale = 0;
  private readonly panDelta = new V3();
  private lastDampAt = 0;
  private controlsEnabled = true;

  // Active pointer tracking
  private readonly pointers = new Map<number, { x: number; y: number; button: number }>();
  private dragMode: DragMode = "none";
  private prevX = 0;
  private prevY = 0;
  private prevPinchDist = 0;
  private prevPinchMidX = 0;
  private prevPinchMidY = 0;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly dom: HTMLElement) {
    this.camera = new PerspectiveCamera(50, 1, 0.01, 1000);
    this.camera.position.set(2, 1.6, 2.5);
    this.syncUpQuat();
    this.camera.lookAt(this.target);
    this.dom.style.touchAction = "none";
    this.attachEvents();
  }

  private syncUpQuat(): void {
    this.yUp.setFromUnitVectors(this.camera.up, Y_UP);
    this.unYup.copy(this.yUp).invert();
  }

  private resetVelocity(): void {
    this.dTheta = 0;
    this.dPhi = 0;
    this.dLogScale = 0;
    this.panDelta.set(0, 0, 0);
    this.lastDampAt = 0;
  }

  private get hasVelocity(): boolean {
    const panTol = Math.max(1e-5, this.sceneRadius * 1e-5);
    return (
      Math.abs(this.dTheta) > 1e-5
      || Math.abs(this.dPhi) > 1e-5
      || Math.abs(this.dLogScale) > 1e-5
      || this.panDelta.lengthSq() > panTol * panTol
    );
  }

  private attachEvents(): void {
    const listen = <T extends Event>(
      target: EventTarget,
      type: string,
      fn: (e: T) => void,
      opts?: AddEventListenerOptions,
    ): void => {
      target.addEventListener(type, fn as EventListener, opts);
      this.offs.push(() => target.removeEventListener(type, fn as EventListener, opts));
    };

    listen<PointerEvent>(this.dom, "pointerdown", (e) => this.onPointerDown(e));
    listen<PointerEvent>(window, "pointermove", (e) => this.onPointerMove(e));
    listen<PointerEvent>(window, "pointerup", (e) => this.onPointerUp(e));
    listen<PointerEvent>(window, "pointercancel", (e) => this.onPointerUp(e));
    listen<Event>(window, "blur", () => {
      this.pointers.clear();
      this.dragMode = "none";
    });
    listen<WheelEvent>(this.dom, "wheel", (e) => this.onWheel(e), { passive: false });
  }

  private interruptAutoMotion(): void {
    this.cancelFlight();
    if (this.swayOn) this.setSway(false);
  }

  private onPointerDown(e: PointerEvent): void {
    this.interruptAutoMotion();
    if (!this.controlsEnabled) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button });
    if (this.pointers.size === 1) {
      this.prevX = e.clientX;
      this.prevY = e.clientY;
      if (e.button === 2 || (e.button === 0 && (e.shiftKey || e.ctrlKey || e.metaKey))) {
        this.dragMode = "pan";
      } else if (e.button === 1) {
        this.dragMode = "dolly";
      } else if (e.button === 0) {
        this.dragMode = "orbit";
      } else {
        this.dragMode = "none";
      }
    } else if (this.pointers.size === 2) {
      this.dragMode = "touch2";
      const [a, b] = Array.from(this.pointers.values());
      this.prevPinchDist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
      this.prevPinchMidX = 0.5 * (a!.x + b!.x);
      this.prevPinchMidY = 0.5 * (a!.y + b!.y);
    }
  }

  private onPointerMove(e: PointerEvent): void {
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    if (e.pointerType === "mouse" && e.buttons === 0) {
      this.onPointerUp(e);
      return;
    }
    p.x = e.clientX;
    p.y = e.clientY;
    if (!this.controlsEnabled || this.dragMode === "none") return;

    const h = Math.max(1, this.dom.clientHeight);
    if (this.dragMode === "touch2" && this.pointers.size >= 2) {
      const [a, b] = Array.from(this.pointers.values());
      const dist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
      const midX = 0.5 * (a!.x + b!.x);
      const midY = 0.5 * (a!.y + b!.y);
      // Simultaneous 2-finger screen-space pan
      this.queuePan(midX - this.prevPinchMidX, midY - this.prevPinchMidY);
      // Simultaneous pinch dolly
      if (this.prevPinchDist > 4 && dist > 4) {
        const ratio = this.prevPinchDist / dist;
        this.dLogScale = clamp(this.dLogScale + clamp(Math.log(ratio) * ZOOM_SPEED, -0.5, 0.5), -1.5, 1.5);
      }
      this.prevPinchDist = dist;
      this.prevPinchMidX = midX;
      this.prevPinchMidY = midY;
      this.onChange?.();
      return;
    }

    const dx = e.clientX - this.prevX;
    const dy = e.clientY - this.prevY;
    this.prevX = e.clientX;
    this.prevY = e.clientY;
    if (dx === 0 && dy === 0) return;

    if (this.dragMode === "orbit") {
      this.dTheta -= (2 * Math.PI * dx / h) * ROTATE_SPEED;
      this.dPhi -= (2 * Math.PI * dy / h) * ROTATE_SPEED;
      this.onChange?.();
    } else if (this.dragMode === "pan") {
      this.queuePan(dx, dy);
      this.onChange?.();
    } else if (this.dragMode === "dolly") {
      this.dLogScale = clamp(this.dLogScale + clamp((dy / h) * 2.5 * ZOOM_SPEED, -0.4, 0.4), -1.5, 1.5);
      this.onChange?.();
    }
  }

  private onPointerUp(e: PointerEvent): void {
    if (!this.pointers.delete(e.pointerId)) return;
    if (this.pointers.size === 0) {
      this.dragMode = "none";
    } else if (this.pointers.size === 1) {
      const [rem] = Array.from(this.pointers.values());
      this.prevX = rem!.x;
      this.prevY = rem!.y;
      this.dragMode = rem!.button === 2 ? "pan" : rem!.button === 1 ? "dolly" : "orbit";
    } else if (this.pointers.size >= 2) {
      const [a, b] = Array.from(this.pointers.values());
      this.prevPinchDist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
      this.prevPinchMidX = 0.5 * (a!.x + b!.x);
      this.prevPinchMidY = 0.5 * (a!.y + b!.y);
      this.dragMode = "touch2";
    }
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    this.interruptAutoMotion();
    if (!this.controlsEnabled) return;
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY;
    const step = clamp(delta * 0.0012 * ZOOM_SPEED, -0.35, 0.35);
    if (Math.abs(step) < 1e-6) return;

    // Zoom-to-cursor: shift target slightly toward the cursor point on the target plane so the
    // hovered region stays anchored under the mouse pointer.
    const rect = this.dom.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      this.camera.unprojectRay(ndcX, ndcY, rayOriginTmp, rayDirTmp);
      fwdTmp.copy(this.target).sub(this.camera.position);
      const dist = fwdTmp.length();
      if (dist > 1e-5) {
        const planeN = fwdTmp.scale(1 / dist);
        const denom = rayDirTmp.dot(planeN);
        if (denom > 1e-3) {
          const hitT = dist / denom;
          const newDist = clamp(dist * Math.exp(step), this.minDistance || 1e-4, this.maxDistance);
          const ratio = newDist / dist;
          // Anchor point = rayOrigin + hitT * rayDir; shift target by (1 - ratio) * (anchor - target).
          const ax = rayOriginTmp.x + rayDirTmp.x * hitT - this.target.x;
          const ay = rayOriginTmp.y + rayDirTmp.y * hitT - this.target.y;
          const az = rayOriginTmp.z + rayDirTmp.z * hitT - this.target.z;
          const shift = 1 - ratio;
          this.panDelta.x += ax * shift;
          this.panDelta.y += ay * shift;
          this.panDelta.z += az * shift;
        }
      }
    }
    this.dLogScale = clamp(this.dLogScale + step, -1.5, 1.5);
    this.onChange?.();
  }

  private queuePan(dxPx: number, dyPx: number): void {
    const h = Math.max(1, this.dom.clientHeight);
    const dist = this.camera.position.distanceTo(this.target);
    const targetHeight = 2 * dist * Math.tan(degToRad(this.camera.fov) * 0.5);
    const scale = (targetHeight / h) * PAN_SPEED;
    const v = this.camera.viewMatrix;
    // Camera right & up axes in world space are rows 0 and 1 of viewMatrix.
    rightTmp.set(v[0]!, v[4]!, v[8]!);
    upTmp.set(v[1]!, v[5]!, v[9]!);
    this.panDelta.addScaled(rightTmp, -dxPx * scale);
    this.panDelta.addScaled(upTmp, dyPx * scale);
  }

  private applyLimits(): void {
    if (!this.hasBounds) {
      this.minDistance = 0;
      this.maxDistance = Infinity;
      return;
    }
    this.minDistance = minOrbitDistance(this.sceneRadius);
    this.maxDistance = Math.max(this.sceneRadius * 4.5, this.refDistance * 2.4, 8);
  }

  setReferenceDistance(distance: number): void {
    this.refDistance = Number.isFinite(distance) && distance > 0 ? distance : 0;
    this.applyLimits();
  }

  get referenceDistance(): number {
    return this.refDistance;
  }

  setSceneBounds(bounds: SplatBounds): void {
    this.hasBounds = true;
    this.sceneRadius = bounds.radius;
    setClipping(this.camera, bounds.radius);
    this.applyLimits();
  }

  clearSceneBounds(): void {
    this.hasBounds = false;
    this.refDistance = 0;
    this.applyLimits();
  }

  get radius(): number {
    return this.sceneRadius;
  }

  /** Updates the camera up axis in-place (zero controls rebuild, zero listener churn). */
  private ensureUp(up: Vec3): void {
    const next = v3(up).normalize();
    if (next.lengthSq() < 0.5 || next.distanceTo(this.camera.up) < 1e-4) return;
    this.camera.up.copy(next);
    this.syncUpQuat();
  }

  private clampCameraDistance(): void {
    if (!this.hasBounds) return;
    offsetTmp.copy(this.camera.position).sub(this.target);
    const dist = offsetTmp.length();
    if (dist <= 1e-8) return;
    const clamped = clamp(dist, this.minDistance, this.maxDistance);
    if (clamped !== dist) {
      offsetTmp.scale(clamped / dist);
      this.camera.position.copy(this.target).add(offsetTmp);
    }
  }

  setPose(pose: CameraPose, animate = false, duration = 900): void {
    this.ensureUp(pose.up);
    const toPos = v3(pose.position);
    const toTarget = v3(pose.target);
    if (!animate) {
      this.flight = null;
      this.sway = null;
      this.resetVelocity();
      this.controlsEnabled = true;
      this.camera.position.copy(toPos);
      this.target.copy(toTarget);
      this.clampCameraDistance();
      this.camera.fov = pose.fov;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.target);
      return;
    }
    this.startFlight(toPos, toTarget, pose.fov, duration);
  }

  getPose(): CameraPose {
    return {
      position: arr(this.camera.position),
      target: arr(this.target),
      up: arr(this.camera.up),
      fov: round(this.camera.fov),
    };
  }

  /** Double-tap: glide to look at `point` from the current direction, a bit closer. */
  flyTo(point: Vec3, duration = 650): void {
    const target = v3(point);
    const dir = this.camera.position.clone().sub(this.target);
    const dist = dir.length();
    const nextDist = clamp(dist * 0.6, this.minDistance * 3, this.sceneRadius * 3);
    dir.normalize().scale(nextDist);
    this.startFlight(target.clone().add(dir), target, this.camera.fov, duration);
  }

  /** Focus a pin: keep the viewing direction and move to a comfortable reading distance. */
  focus(point: Vec3, opts: { distance?: number; duration?: number; gentle?: boolean; screenShiftX?: number } = {}): void {
    const pin = v3(point);
    const dir = this.camera.position.clone().sub(this.target);
    const current = dir.length();
    dir.normalize();
    const comfy = Math.max(this.sceneRadius * 0.6, this.minDistance * 4);
    const d = opts.distance
      ?? (opts.gentle ? clamp(current, this.minDistance * 4, Math.max(comfy, this.sceneRadius * 1.2)) : comfy);
    const target = pin.clone();
    const shift = opts.screenShiftX ?? 0;
    if (shift !== 0) {
      fwdTmp.copy(dir).negate();
      rightTmp.crossVectors(fwdTmp, this.camera.up).normalize();
      const halfWidth = d * Math.tan(degToRad(this.camera.fov) / 2) * this.camera.aspect;
      if (Number.isFinite(halfWidth) && rightTmp.lengthSq() > 0.5) target.addScaled(rightTmp, shift * halfWidth);
    }
    this.startFlight(target.clone().add(dir.scale(d)), target, this.camera.fov, opts.duration ?? (opts.gentle ? 700 : 850));
  }

  static poseForBounds(bounds: SplatBounds): CameraPose {
    const [cx, cy, cz] = bounds.center;
    const r = bounds.radius;
    return {
      position: [cx + r * 1.1, cy + r * 0.7, cz + r * 1.5],
      target: [cx, cy, cz],
      up: [0, 1, 0],
      fov: 50,
    };
  }

  /** Cinematic opening micro-dolly into the CURRENT pose (call right after `setPose(initial)`). */
  playIntro(duration = INTRO_MS): void {
    if (duration <= 0 || prefersReducedMotion()) return;
    const target = this.target.clone();
    const toPos = this.camera.position.clone();
    const s = new Spherical().setFromV3(offsetTmp.copy(toPos).sub(target).applyQuat(this.yUp));
    if (!(s.radius > 1e-6)) return;
    s.radius *= INTRO_PULLBACK;
    s.theta += degToRad(INTRO_SIDE_DEG);
    s.makeSafe();
    s.toV3(offsetTmp).applyQuat(this.unYup);
    this.camera.position.copy(target).add(offsetTmp);
    this.camera.lookAt(target);
    this.startFlight(toPos, target, this.camera.fov, duration, { easing: easeOutCubic, intro: true });
  }

  get introActive(): boolean {
    return this.flight?.intro === true;
  }

  completeFlight(): void {
    const f = this.flight;
    if (f) this.update(f.start + f.duration);
  }

  private startFlight(
    toPos: V3,
    toTarget: V3,
    toFov: number,
    duration: number,
    opts: { easing?: (t: number) => number; intro?: boolean } = {},
  ): void {
    this.sway = null;
    this.resetVelocity();
    if (duration <= 0 || prefersReducedMotion()) {
      this.flight = null;
      this.camera.position.copy(toPos);
      this.target.copy(toTarget);
      this.camera.fov = toFov;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.target);
      this.controlsEnabled = true;
      this.onChange?.();
      return;
    }
    const fromTarget = this.target.clone();
    const from = new Spherical().setFromV3(offsetTmp.copy(this.camera.position).sub(fromTarget).applyQuat(this.yUp));
    const to = new Spherical().setFromV3(offsetTmp.copy(toPos).sub(toTarget).applyQuat(this.yUp));
    let dTheta = to.theta - from.theta;
    if (dTheta > Math.PI) dTheta -= 2 * Math.PI;
    else if (dTheta < -Math.PI) dTheta += 2 * Math.PI;
    to.theta = from.theta + dTheta;
    this.flight = {
      fromTarget,
      toTarget,
      from,
      to,
      unYup: this.unYup.clone(),
      fromFov: this.camera.fov,
      toFov,
      toPos,
      start: performance.now(),
      duration,
      easing: opts.easing ?? ease,
      intro: opts.intro === true,
    };
    this.controlsEnabled = false;
  }

  /** True while the camera moves on its own (flight, intro, sway, or damping tail). */
  get animating(): boolean {
    return this.flight !== null || this.swayOn || this.hasVelocity;
  }

  cancelFlight(): void {
    if (!this.flight) return;
    this.flight = null;
    this.resetVelocity();
    this.controlsEnabled = true;
  }

  setSway(on: boolean): void {
    if (on === this.swayOn) return;
    this.swayOn = on;
    this.sway = null;
    if (on) this.resetVelocity();
    this.onSwayChange?.(on);
  }

  get swaying(): boolean {
    return this.swayOn;
  }

  pauseClock(): void {
    if (this.sway) this.sway.last = -1;
    this.lastDampAt = 0;
  }

  private updateSway(now: number): void {
    let st = this.sway;
    if (!st) {
      const base = new Spherical().setFromV3(offsetTmp.copy(this.camera.position).sub(this.target).applyQuat(this.yUp));
      st = this.sway = { base, unYup: this.unYup.clone(), t: 0, last: now };
    }
    const dt = st.last < 0 ? SWAY_NOMINAL_STEP_MS : now - st.last;
    st.t += dt > SWAY_GAP_MS ? SWAY_NOMINAL_STEP_MS : Math.max(0, dt);
    st.last = now;
    const w = (2 * Math.PI * st.t) / SWAY_PERIOD_MS;
    const env = smoothstep(Math.min(1, st.t / SWAY_RAMP_MS));
    const s = sphTmp.set(
      st.base.radius,
      st.base.phi + degToRad(SWAY_ELEVATION_DEG) * Math.sin(2 * w) * env,
      st.base.theta + degToRad(SWAY_AZIMUTH_DEG) * Math.sin(w) * env,
    );
    s.makeSafe();
    s.toV3(offsetTmp).applyQuat(st.unYup);
    this.camera.position.copy(this.target).add(offsetTmp);
    this.camera.lookAt(this.target);
  }

  /** Advances flight / sway / frame-rate-independent damping. Returns true if camera moved. */
  update(now: number): boolean {
    const f = this.flight;
    if (f) {
      const t = Math.max(0, Math.min(1, (now - f.start) / f.duration));
      const k = f.easing(t);
      this.target.lerpVectors(f.fromTarget, f.toTarget, k);
      if (t >= 1) {
        this.camera.position.copy(f.toPos);
      } else {
        const s = sphTmp.set(
          f.from.radius + (f.to.radius - f.from.radius) * k,
          f.from.phi + (f.to.phi - f.from.phi) * k,
          f.from.theta + (f.to.theta - f.from.theta) * k,
        );
        s.makeSafe();
        s.toV3(offsetTmp).applyQuat(f.unYup);
        this.camera.position.copy(this.target).add(offsetTmp);
      }
      this.camera.fov = f.fromFov + (f.toFov - f.fromFov) * k;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.target);
      if (t >= 1) {
        this.flight = null;
        this.resetVelocity();
        this.controlsEnabled = true;
      }
      return true;
    }
    if (this.swayOn) {
      this.updateSway(now);
      return true;
    }
    if (!this.hasVelocity) {
      this.resetVelocity();
      return false;
    }

    const dtSec = this.lastDampAt > 0 ? clamp((now - this.lastDampAt) / 1000, 1 / 240, DAMP_MAX_DT) : 1 / 60;
    this.lastDampAt = now;
    const damp = 1 - Math.exp(-DAMP_LAMBDA * dtSec);

    offsetTmp.copy(this.camera.position).sub(this.target).applyQuat(this.yUp);
    sphTmp.setFromV3(offsetTmp);

    sphTmp.theta += this.dTheta * damp;
    sphTmp.phi += this.dPhi * damp;
    sphTmp.makeSafe();
    sphTmp.radius *= Math.exp(this.dLogScale * damp);
    if (this.hasBounds) {
      const clampedRadius = clamp(sphTmp.radius, this.minDistance, this.maxDistance);
      if (clampedRadius !== sphTmp.radius) {
        sphTmp.radius = clampedRadius;
        this.dLogScale = 0;
      }
    } else if (sphTmp.radius < 1e-4) {
      sphTmp.radius = 1e-4;
      this.dLogScale = 0;
    }

    this.target.addScaled(this.panDelta, damp);
    sphTmp.toV3(offsetTmp).applyQuat(this.unYup);
    this.camera.position.copy(this.target).add(offsetTmp);
    this.camera.lookAt(this.target);

    const decay = 1 - damp;
    this.dTheta *= decay;
    this.dPhi *= decay;
    this.dLogScale *= decay;
    this.panDelta.scale(decay);

    if (!this.hasVelocity) this.resetVelocity();
    return true;
  }

  setAspect(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.pointers.clear();
  }
}
