/**
 * Camera + OrbitControls with smooth animated transitions (reset / fly-to / pin focus), the
 * cinematic opening micro-dolly and the "volumetric sway" showcase orbit.
 * Left-drag / one finger: orbit · Right-drag / two fingers: pan + pinch zoom · Wheel: zoom.
 * Any pointer down or wheel on the canvas (capture phase, i.e. before OrbitControls sees it)
 * cancels a running flight / intro and switches sway off, so user input is never fought.
 * 相机与轨道控制：单指旋转、双指平移缩放、滚轮缩放，平滑飞行、开场微推镜与空间微动展示。
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { CameraPose, Vec3 } from "../bridge/protocol";
import type { SplatBounds } from "./splat/splatData";

/**
 * A flight interpolates the orbit target linearly and the camera offset around it in
 * spherical coordinates (radius, polar, azimuth — shortest way round), expressed in the
 * camera's up-aligned frame. The camera therefore swings around the subject instead of
 * cutting a straight chord through furniture and walls.
 */
interface Flight {
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  from: THREE.Spherical;
  to: THREE.Spherical;
  /** Rotates the up-aligned frame back to world space. */
  unYup: THREE.Quaternion;
  fromFov: number;
  toFov: number;
  toPos: THREE.Vector3;
  start: number;
  duration: number;
  easing: (t: number) => number;
  /** The opening micro-dolly (cancelled by input like any flight, but reported separately). */
  intro: boolean;
}

/**
 * Sway state: the camera offset around the target captured when sway (re)starts, expressed in
 * the up-aligned frame, plus the accumulated sway clock (a hidden-tab gap counts as one frame,
 * so the camera never jumps when the page comes back).
 */
interface SwayState {
  base: THREE.Spherical;
  unYup: THREE.Quaternion;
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
/** Frame gaps longer than this are loop wake-ups (hidden tab), not motion time (≥ 1 fps stays real-time). */
const SWAY_GAP_MS = 1000;
const SWAY_NOMINAL_STEP_MS = 1000 / 60;

const Y_UP = new THREE.Vector3(0, 1, 0);
const offsetTmp = new THREE.Vector3();
const rightTmp = new THREE.Vector3();
const fwdTmp = new THREE.Vector3();
const sphTmp = new THREE.Spherical();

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
const v3 = (v: Vec3): THREE.Vector3 => new THREE.Vector3(v[0], v[1], v[2]);
const arr = (v: THREE.Vector3): Vec3 => [round(v.x), round(v.y), round(v.z)];
const round = (x: number): number => Math.round(x * 10000) / 10000;
const dist3 = (a: Vec3, b: readonly number[]): number => Math.hypot(a[0] - b[0]!, a[1] - b[1]!, a[2] - b[2]!);

/** Vertical FOV range accepted from a stored pose (real capture cameras sit around 35–65°). */
const POSE_FOV_MIN = 10;
const POSE_FOV_MAX = 120;

/**
 * A stored `initial_camera` is trusted only when it actually frames the loaded scene:
 * finite, non-degenerate, sane FOV, target near the robust scene center and camera not
 * absurdly far. Close-range real capture cameras are accepted on purpose: a camera standing
 * INSIDE the scene bounds, 0.5–3 m from its target, is exactly what a room scan produces
 * (OrbitControls merely clamps a pose closer than its minimum distance).
 * Otherwise the viewer falls back to `CameraRig.poseForBounds()`.
 */
export function poseIsUsable(pose: CameraPose, bounds: SplatBounds | null): boolean {
  const all = [...pose.position, ...pose.target, ...pose.up, pose.fov];
  if (!all.every(Number.isFinite)) return false;
  if (pose.fov < POSE_FOV_MIN || pose.fov > POSE_FOV_MAX) return false;
  const dist = dist3(pose.position, pose.target);
  if (dist <= 1e-3) return false;
  const up = Math.hypot(pose.up[0], pose.up[1], pose.up[2]);
  if (up < 1e-6) return false;
  // Up exactly (anti)parallel to the view direction: lookAt has no defined roll there.
  const dot = ((pose.target[0] - pose.position[0]) * pose.up[0] + (pose.target[1] - pose.position[1]) * pose.up[1]
    + (pose.target[2] - pose.position[2]) * pose.up[2]) / (dist * up);
  if (Math.abs(dot) > 0.999999) return false;
  if (!bounds) return true;
  const r = bounds.radius;
  if (dist3(pose.target, bounds.center) > Math.max(r * 3.5, 4.0)) return false;
  if (dist3(pose.position, bounds.center) > Math.max(r * 10.0, 25.0)) return false;
  return true;
}

/** OrbitControls close-up limit: small enough to inspect a pin on a desk even in a 30 m scene. */
function minOrbitDistance(radius: number): number {
  return Math.min(0.15, Math.max(0.01, radius * 0.005));
}

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  /** Fired on every user-driven camera change (survives controls rebuilds). */
  onChange: (() => void) | null = null;
  /** Fired whenever sway is switched on or off (by API or by user input). */
  onSwayChange: ((on: boolean) => void) | null = null;
  private flight: Flight | null = null;
  private sceneRadius = 2;
  private hasBounds = false;
  /** Orbit distance of the space's initial camera (keeps an explicit far pose reachable). */
  private refDistance = 0;
  private swayOn = false;
  private sway: SwayState | null = null;
  private readonly onUserInput = (): void => {
    this.cancelFlight();
    if (this.swayOn) this.setSway(false);
  };

  constructor(private readonly dom: HTMLElement) {
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    this.camera.position.set(2, 1.6, 2.5);
    this.controls = this.createControls();
    // Capture phase on the canvas itself: runs before OrbitControls' own listeners, so the
    // very pointerdown / wheel that interrupts a flight already drives the controls.
    dom.addEventListener("pointerdown", this.onUserInput, true);
    dom.addEventListener("wheel", this.onUserInput, { capture: true, passive: true });
  }

  private createControls(): OrbitControls {
    const c = new OrbitControls(this.camera, this.dom);
    c.enableDamping = true;
    c.dampingFactor = 0.085;
    c.rotateSpeed = 0.7;
    c.panSpeed = 0.8;
    c.zoomSpeed = 0.9;
    c.screenSpacePanning = true;
    c.zoomToCursor = true;
    c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    c.addEventListener("change", () => this.onChange?.());
    this.applyLimits(c);
    return c;
  }

  private applyLimits(c: OrbitControls): void {
    if (!this.hasBounds) {
      // No scene yet: never clamp a pose against a previous space's radius.
      c.minDistance = 0;
      c.maxDistance = Infinity;
      return;
    }
    // Close-up limit small enough to inspect a pin on a desk even in a 30 m scene.
    c.minDistance = minOrbitDistance(this.sceneRadius);
    // Soft confinement: enough to see the whole scene (and any explicit initial_camera
    // distance), not enough to drift tens of metres out into the black void.
    c.maxDistance = Math.max(this.sceneRadius * 4.5, this.refDistance * 2.4, 8);
  }

  /**
   * Orbit distance of the space's stored / framed initial pose. Call before `setSceneBounds`
   * (and whenever the default view changes) so the confinement never clamps that pose.
   */
  setReferenceDistance(distance: number): void {
    this.refDistance = Number.isFinite(distance) && distance > 0 ? distance : 0;
    this.applyLimits(this.controls);
  }

  get referenceDistance(): number {
    return this.refDistance;
  }

  setSceneBounds(bounds: SplatBounds): void {
    this.hasBounds = true;
    this.sceneRadius = bounds.radius;
    this.camera.near = Math.min(0.05, Math.max(0.005, bounds.radius * 0.001));
    this.camera.far = Math.max(100, bounds.radius * 60);
    this.camera.updateProjectionMatrix();
    this.applyLimits(this.controls);
  }

  /** Drops scene-specific distance limits (between spaces / while loading). */
  clearSceneBounds(): void {
    this.hasBounds = false;
    this.refDistance = 0;
    this.applyLimits(this.controls);
  }

  get radius(): number {
    return this.sceneRadius;
  }

  /** OrbitControls caches the up-axis quaternion at construction, so rebuild when up changes. */
  private ensureUp(up: Vec3): void {
    const next = v3(up).normalize();
    if (next.lengthSq() < 0.5 || next.distanceTo(this.camera.up) < 1e-4) return;
    const target = this.controls.target.clone();
    const enabled = this.controls.enabled;
    this.controls.dispose();
    this.camera.up.copy(next);
    this.controls = this.createControls();
    this.controls.target.copy(target);
    this.controls.enabled = enabled;
  }

  setPose(pose: CameraPose, animate = false, duration = 900): void {
    this.ensureUp(pose.up);
    const toPos = v3(pose.position);
    const toTarget = v3(pose.target);
    if (!animate) {
      this.flight = null;
      this.sway = null; // sway (if on) re-bases around the new pose
      this.camera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      this.camera.fov = pose.fov;
      this.camera.updateProjectionMatrix();
      this.controls.update();
      return;
    }
    this.startFlight(toPos, toTarget, pose.fov, duration);
  }

  getPose(): CameraPose {
    return {
      position: arr(this.camera.position),
      target: arr(this.controls.target),
      up: arr(this.camera.up),
      fov: round(this.camera.fov),
    };
  }

  /** Double-tap: glide to look at `point` from the current direction, a bit closer. */
  flyTo(point: Vec3, duration = 650): void {
    const target = v3(point);
    const dir = this.camera.position.clone().sub(this.controls.target);
    const dist = dir.length();
    const nextDist = THREE.MathUtils.clamp(dist * 0.6, this.controls.minDistance * 3, this.sceneRadius * 3);
    dir.normalize().multiplyScalar(nextDist);
    this.startFlight(target.clone().add(dir), target, this.camera.fov, duration);
  }

  /**
   * Focus a pin: keep the viewing direction and move to a comfortable reading distance.
   * `gentle` keeps roughly the current distance (only clamped into a sensible band) so a
   * click on a pin re-centres it without a dramatic zoom.
   * `screenShiftX` (NDC units, −1…1) places the pin left/right of the centre, e.g. to keep it
   * clear of a side sheet covering the right part of the viewport.
   */
  focus(point: Vec3, opts: { distance?: number; duration?: number; gentle?: boolean; screenShiftX?: number } = {}): void {
    const pin = v3(point);
    const dir = this.camera.position.clone().sub(this.controls.target);
    const current = dir.length();
    dir.normalize();
    const comfy = Math.max(this.sceneRadius * 0.6, this.controls.minDistance * 4);
    const d = opts.distance
      ?? (opts.gentle ? THREE.MathUtils.clamp(current, this.controls.minDistance * 4, Math.max(comfy, this.sceneRadius * 1.2)) : comfy);
    const target = pin.clone();
    const shift = opts.screenShiftX ?? 0;
    if (shift !== 0) {
      // Move the orbit target sideways so the pin lands at NDC x = −shift.
      fwdTmp.copy(dir).negate();
      rightTmp.crossVectors(fwdTmp, this.camera.up).normalize();
      const halfWidth = d * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2) * this.camera.aspect;
      if (Number.isFinite(halfWidth) && rightTmp.lengthSq() > 0.5) target.addScaledVector(rightTmp, shift * halfWidth);
    }
    this.startFlight(target.clone().add(dir.multiplyScalar(d)), target, this.camera.fov, opts.duration ?? (opts.gentle ? 700 : 850));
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

  /**
   * Cinematic opening micro-dolly into the CURRENT pose (call right after `setPose(initial)`):
   * the camera starts 5% further out and 2.5° to the side and glides in with an ease-out cubic.
   * Skipped under prefers-reduced-motion. Cancelled by any pointer / wheel input or camera call.
   */
  playIntro(duration = INTRO_MS): void {
    if (duration <= 0 || prefersReducedMotion()) return;
    const target = this.controls.target.clone();
    const toPos = this.camera.position.clone();
    const yUp = new THREE.Quaternion().setFromUnitVectors(this.camera.up, Y_UP);
    const s = new THREE.Spherical().setFromVector3(offsetTmp.copy(toPos).sub(target).applyQuaternion(yUp));
    if (!(s.radius > 1e-6)) return;
    s.radius *= INTRO_PULLBACK;
    s.theta += THREE.MathUtils.degToRad(INTRO_SIDE_DEG);
    s.makeSafe();
    offsetTmp.setFromSpherical(s).applyQuaternion(yUp.invert());
    this.camera.position.copy(target).add(offsetTmp);
    this.camera.lookAt(target);
    this.startFlight(toPos, target, this.camera.fov, duration, { easing: easeOutCubic, intro: true });
  }

  /** True while the opening micro-dolly is running. */
  get introActive(): boolean {
    return this.flight?.intro === true;
  }

  /** Jumps a running flight (e.g. the intro) to its exact destination. */
  completeFlight(): void {
    const f = this.flight;
    if (f) this.update(f.start + f.duration);
  }

  private startFlight(
    toPos: THREE.Vector3,
    toTarget: THREE.Vector3,
    toFov: number,
    duration: number,
    opts: { easing?: (t: number) => number; intro?: boolean } = {},
  ): void {
    this.sway = null; // sway (if on) re-bases around the destination once the flight lands
    if (duration <= 0 || prefersReducedMotion()) {
      this.flight = null;
      this.camera.position.copy(toPos);
      this.controls.target.copy(toTarget);
      this.camera.fov = toFov;
      this.camera.updateProjectionMatrix();
      this.controls.enabled = true;
      this.controls.update();
      this.onChange?.();
      return;
    }
    const yUp = new THREE.Quaternion().setFromUnitVectors(this.camera.up, Y_UP);
    const fromTarget = this.controls.target.clone();
    const from = new THREE.Spherical().setFromVector3(offsetTmp.copy(this.camera.position).sub(fromTarget).applyQuaternion(yUp));
    const to = new THREE.Spherical().setFromVector3(offsetTmp.copy(toPos).sub(toTarget).applyQuaternion(yUp));
    // Shortest way round the azimuth.
    let dTheta = to.theta - from.theta;
    if (dTheta > Math.PI) dTheta -= 2 * Math.PI;
    else if (dTheta < -Math.PI) dTheta += 2 * Math.PI;
    to.theta = from.theta + dTheta;
    this.flight = {
      fromTarget,
      toTarget,
      from,
      to,
      unYup: yUp.clone().invert(),
      fromFov: this.camera.fov,
      toFov,
      toPos,
      start: performance.now(),
      duration,
      easing: opts.easing ?? ease,
      intro: opts.intro === true,
    };
    this.controls.enabled = false;
  }

  /** True while the camera moves on its own (flight, intro or sway). */
  get animating(): boolean {
    return this.flight !== null || this.swayOn;
  }

  cancelFlight(): void {
    if (!this.flight) return;
    this.flight = null;
    this.controls.enabled = true;
  }

  /**
   * Volumetric sway: a gentle figure-8 parallax (±4.5° azimuth, ±1.5° elevation, 9 s period)
   * around the current target, faded in over 1.4 s. Switched off by any pointer / wheel input.
   */
  setSway(on: boolean): void {
    if (on === this.swayOn) return;
    this.swayOn = on;
    this.sway = null;
    // Leaving sway: OrbitControls simply continues from wherever the camera is now.
    this.onSwayChange?.(on);
  }

  get swaying(): boolean {
    return this.swayOn;
  }

  /** The render loop paused (hidden page): the next sway frame advances one nominal step only. */
  pauseClock(): void {
    if (this.sway) this.sway.last = -1;
  }

  private updateSway(now: number): void {
    let st = this.sway;
    if (!st) {
      const yUp = new THREE.Quaternion().setFromUnitVectors(this.camera.up, Y_UP);
      const base = new THREE.Spherical().setFromVector3(offsetTmp.copy(this.camera.position).sub(this.controls.target).applyQuaternion(yUp));
      st = this.sway = { base, unYup: yUp.invert(), t: 0, last: now };
    }
    // Real time on slow GPUs too; only a wake-up gap (hidden tab, stalled loop) counts as one frame.
    const dt = st.last < 0 ? SWAY_NOMINAL_STEP_MS : now - st.last;
    st.t += dt > SWAY_GAP_MS ? SWAY_NOMINAL_STEP_MS : Math.max(0, dt);
    st.last = now;
    const w = (2 * Math.PI * st.t) / SWAY_PERIOD_MS;
    const env = smoothstep(Math.min(1, st.t / SWAY_RAMP_MS));
    const s = sphTmp.set(
      st.base.radius,
      st.base.phi + THREE.MathUtils.degToRad(SWAY_ELEVATION_DEG) * Math.sin(2 * w) * env,
      st.base.theta + THREE.MathUtils.degToRad(SWAY_AZIMUTH_DEG) * Math.sin(w) * env,
    );
    s.makeSafe();
    offsetTmp.setFromSpherical(s).applyQuaternion(st.unYup);
    this.camera.position.copy(this.controls.target).add(offsetTmp);
    this.camera.lookAt(this.controls.target);
  }

  /** Advances animation / damping. Returns true when the camera moved this frame. */
  update(now: number): boolean {
    const f = this.flight;
    if (f) {
      // rAF timestamps can precede the performance.now() captured in startFlight: clamp to
      // [0, 1] so the first frame never extrapolates backwards (visible jerk).
      const t = Math.max(0, Math.min(1, (now - f.start) / f.duration));
      const k = f.easing(t);
      this.controls.target.lerpVectors(f.fromTarget, f.toTarget, k);
      if (t >= 1) {
        this.camera.position.copy(f.toPos);
      } else {
        const s = sphTmp.set(
          f.from.radius + (f.to.radius - f.from.radius) * k,
          f.from.phi + (f.to.phi - f.from.phi) * k,
          f.from.theta + (f.to.theta - f.from.theta) * k,
        );
        s.makeSafe();
        offsetTmp.setFromSpherical(s).applyQuaternion(f.unYup);
        this.camera.position.copy(this.controls.target).add(offsetTmp);
      }
      this.camera.fov = f.fromFov + (f.toFov - f.fromFov) * k;
      this.camera.updateProjectionMatrix();
      this.camera.lookAt(this.controls.target);
      if (t >= 1) {
        this.flight = null;
        this.controls.enabled = true;
        this.controls.update();
      }
      return true;
    }
    if (this.swayOn) {
      this.updateSway(now);
      return true;
    }
    return this.controls.update();
  }

  setAspect(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  dispose(): void {
    this.dom.removeEventListener("pointerdown", this.onUserInput, true);
    this.dom.removeEventListener("wheel", this.onUserInput, { capture: true });
    this.controls.dispose();
  }
}