/**
 * Minimal zero-allocation 3D math & WebGL2 perspective camera (column-major Float32Array).
 * Replaces Three.js Vector3 / Quaternion / Spherical / Matrix4 / PerspectiveCamera / Raycaster.
 * 极简零分配 3D 数学与 WebGL2 透视相机模块（列主序 Float32Array），完全摆脱 Three.js 依赖。
 */

export const DEG2RAD = Math.PI / 180;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function degToRad(deg: number): number {
  return deg * DEG2RAD;
}

/** Mutable 3D vector for zero-alloc camera / rig math. */
export class V3 {
  constructor(
    public x = 0,
    public y = 0,
    public z = 0,
  ) {}

  set(x: number, y: number, z: number): this {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }

  copy(v: V3): this {
    this.x = v.x;
    this.y = v.y;
    this.z = v.z;
    return this;
  }

  clone(): V3 {
    return new V3(this.x, this.y, this.z);
  }

  add(v: V3): this {
    this.x += v.x;
    this.y += v.y;
    this.z += v.z;
    return this;
  }

  sub(v: V3): this {
    this.x -= v.x;
    this.y -= v.y;
    this.z -= v.z;
    return this;
  }

  addScaled(v: V3, s: number): this {
    this.x += v.x * s;
    this.y += v.y * s;
    this.z += v.z * s;
    return this;
  }

  scale(s: number): this {
    this.x *= s;
    this.y *= s;
    this.z *= s;
    return this;
  }

  negate(): this {
    this.x = -this.x;
    this.y = -this.y;
    this.z = -this.z;
    return this;
  }

  lengthSq(): number {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  length(): number {
    return Math.hypot(this.x, this.y, this.z);
  }

  distanceTo(v: V3): number {
    return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z);
  }

  dot(v: V3): number {
    return this.x * v.x + this.y * v.y + this.z * v.z;
  }

  normalize(): this {
    const l = Math.hypot(this.x, this.y, this.z);
    if (l > 0) {
      const inv = 1 / l;
      this.x *= inv;
      this.y *= inv;
      this.z *= inv;
    }
    return this;
  }

  crossVectors(a: V3, b: V3): this {
    const ax = a.x, ay = a.y, az = a.z;
    const bx = b.x, by = b.y, bz = b.z;
    this.x = ay * bz - az * by;
    this.y = az * bx - ax * bz;
    this.z = ax * by - ay * bx;
    return this;
  }

  lerpVectors(a: V3, b: V3, t: number): this {
    this.x = a.x + (b.x - a.x) * t;
    this.y = a.y + (b.y - a.y) * t;
    this.z = a.z + (b.z - a.z) * t;
    return this;
  }

  applyQuat(q: Quat): this {
    const vx = this.x, vy = this.y, vz = this.z;
    const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    this.x = vx + qw * tx + (qy * tz - qz * ty);
    this.y = vy + qw * ty + (qz * tx - qx * tz);
    this.z = vz + qw * tz + (qx * ty - qy * tx);
    return this;
  }
}

/** Unit quaternion (x, y, z, w). */
export class Quat {
  constructor(
    public x = 0,
    public y = 0,
    public z = 0,
    public w = 1,
  ) {}

  set(x: number, y: number, z: number, w: number): this {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
    return this;
  }

  copy(q: Quat): this {
    this.x = q.x;
    this.y = q.y;
    this.z = q.z;
    this.w = q.w;
    return this;
  }

  clone(): Quat {
    return new Quat(this.x, this.y, this.z, this.w);
  }

  invert(): this {
    this.x = -this.x;
    this.y = -this.y;
    this.z = -this.z;
    return this;
  }

  normalize(): this {
    const l = Math.hypot(this.x, this.y, this.z, this.w);
    if (l === 0) {
      this.x = 0;
      this.y = 0;
      this.z = 0;
      this.w = 1;
    } else {
      const inv = 1 / l;
      this.x *= inv;
      this.y *= inv;
      this.z *= inv;
      this.w *= inv;
    }
    return this;
  }

  /** Shortest-arc rotation taking unit vector `from` to unit vector `to`. */
  setFromUnitVectors(from: V3, to: V3): this {
    let r = from.dot(to) + 1;
    if (r < 1e-6) {
      r = 0;
      if (Math.abs(from.x) > Math.abs(from.z)) {
        this.x = -from.y;
        this.y = from.x;
        this.z = 0;
        this.w = r;
      } else {
        this.x = 0;
        this.y = -from.z;
        this.z = from.y;
        this.w = r;
      }
    } else {
      this.x = from.y * to.z - from.z * to.y;
      this.y = from.z * to.x - from.x * to.z;
      this.z = from.x * to.y - from.y * to.x;
      this.w = r;
    }
    return this.normalize();
  }
}

export const EPS_PHI = 0.002;

/** Spherical coordinates matching Three.js convention (phi from +Y pole, theta around +Y from +Z). */
export class Spherical {
  constructor(
    public radius = 1,
    public phi = 0,
    public theta = 0,
  ) {}

  set(radius: number, phi: number, theta: number): this {
    this.radius = radius;
    this.phi = phi;
    this.theta = theta;
    return this;
  }

  copy(s: Spherical): this {
    this.radius = s.radius;
    this.phi = s.phi;
    this.theta = s.theta;
    return this;
  }

  clone(): Spherical {
    return new Spherical(this.radius, this.phi, this.theta);
  }

  setFromV3(v: V3): this {
    this.radius = Math.hypot(v.x, v.y, v.z);
    if (this.radius === 0) {
      this.theta = 0;
      this.phi = 0;
    } else {
      this.theta = Math.atan2(v.x, v.z);
      this.phi = Math.acos(clamp(v.y / this.radius, -1, 1));
    }
    return this;
  }

  makeSafe(): this {
    this.phi = clamp(this.phi, EPS_PHI, Math.PI - EPS_PHI);
    return this;
  }

  toV3(out: V3): V3 {
    const sinPhiRadius = Math.sin(this.phi) * this.radius;
    out.x = sinPhiRadius * Math.sin(this.theta);
    out.y = Math.cos(this.phi) * this.radius;
    out.z = sinPhiRadius * Math.cos(this.theta);
    return out;
  }
}

/** Column-major 4x4 Float32Array matrix operations. */
export type Mat4 = Float32Array;

export function createMat4(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

/** Standard right-handed OpenGL/WebGL perspective matrix (NDC z in [-1, 1]). */
export function mat4Perspective(out: Mat4, fovDeg: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(degToRad(fovDeg) * 0.5);
  const nf = 1 / (near - far);
  out.fill(0);
  out[0] = f / Math.max(aspect, 1e-6);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

/** Right-handed column-major view matrix (world → view; camera looks down -Z). */
export function mat4LookAt(out: Mat4, eye: V3, target: V3, up: V3): Mat4 {
  let zx = eye.x - target.x;
  let zy = eye.y - target.y;
  let zz = eye.z - target.z;
  let len = Math.hypot(zx, zy, zz);
  if (len === 0) {
    zz = 1;
  } else {
    const inv = 1 / len;
    zx *= inv;
    zy *= inv;
    zz *= inv;
  }
  let xx = up.y * zz - up.z * zy;
  let xy = up.z * zx - up.x * zz;
  let xz = up.x * zy - up.y * zx;
  len = Math.hypot(xx, xy, xz);
  if (len < 1e-8) {
    // Fallback axis when view is parallel to up
    const hx = Math.abs(zx) < 0.9 ? 1 : 0;
    const hy = hx ? 0 : 1;
    xx = hy * zz;
    xy = -hx * zz;
    xz = hx * zy - hy * zx;
    len = Math.hypot(xx, xy, xz) || 1;
  }
  const invX = 1 / len;
  xx *= invX;
  xy *= invX;
  xz *= invX;
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx; out[4] = xy; out[8] = xz; out[12] = -(xx * eye.x + xy * eye.y + xz * eye.z);
  out[1] = yx; out[5] = yy; out[9] = yz; out[13] = -(yx * eye.x + yy * eye.y + yz * eye.z);
  out[2] = zx; out[6] = zy; out[10] = zz; out[14] = -(zx * eye.x + zy * eye.y + zz * eye.z);
  out[3] = 0;  out[7] = 0;  out[11] = 0;  out[15] = 1;
  return out;
}

/** out = a * b (column-major). `out` may not alias `a` or `b`. */
export function mat4Multiply(out: Mat4, a: Mat4, b: Mat4): Mat4 {
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4]!, b1 = b[c * 4 + 1]!, b2 = b[c * 4 + 2]!, b3 = b[c * 4 + 3]!;
    out[c * 4]     = a[0]! * b0 + a[4]! * b1 + a[8]! * b2  + a[12]! * b3;
    out[c * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2  + a[13]! * b3;
    out[c * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[c * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

/** Inverts a general 4x4 column-major matrix. Returns false if singular. */
export function mat4Invert(out: Mat4, m: Mat4): boolean {
  const m00 = m[0]!, m01 = m[1]!, m02 = m[2]!, m03 = m[3]!;
  const m10 = m[4]!, m11 = m[5]!, m12 = m[6]!, m13 = m[7]!;
  const m20 = m[8]!, m21 = m[9]!, m22 = m[10]!, m23 = m[11]!;
  const m30 = m[12]!, m31 = m[13]!, m32 = m[14]!, m33 = m[15]!;

  const b00 = m00 * m11 - m01 * m10;
  const b01 = m00 * m12 - m02 * m10;
  const b02 = m00 * m13 - m03 * m10;
  const b03 = m01 * m12 - m02 * m11;
  const b04 = m01 * m13 - m03 * m11;
  const b05 = m02 * m13 - m03 * m12;
  const b06 = m20 * m31 - m21 * m30;
  const b07 = m20 * m32 - m22 * m30;
  const b08 = m20 * m33 - m23 * m30;
  const b09 = m21 * m32 - m22 * m31;
  const b10 = m21 * m33 - m23 * m31;
  const b11 = m22 * m33 - m23 * m32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-20) return false;
  det = 1 / det;

  out[0]  = (m11 * b11 - m12 * b10 + m13 * b09) * det;
  out[1]  = (m02 * b10 - m01 * b11 - m03 * b09) * det;
  out[2]  = (m31 * b05 - m32 * b04 + m33 * b03) * det;
  out[3]  = (m22 * b04 - m21 * b05 - m23 * b03) * det;
  out[4]  = (m12 * b08 - m10 * b11 - m13 * b07) * det;
  out[5]  = (m00 * b11 - m02 * b08 + m03 * b07) * det;
  out[6]  = (m32 * b02 - m30 * b05 - m33 * b01) * det;
  out[7]  = (m20 * b05 - m22 * b02 + m23 * b01) * det;
  out[8]  = (m10 * b10 - m11 * b08 + m13 * b06) * det;
  out[9]  = (m01 * b08 - m00 * b10 - m03 * b06) * det;
  out[10] = (m30 * b04 - m31 * b02 + m33 * b00) * det;
  out[11] = (m21 * b02 - m20 * b04 - m23 * b00) * det;
  out[12] = (m11 * b07 - m10 * b09 - m12 * b06) * det;
  out[13] = (m00 * b09 - m01 * b07 + m02 * b06) * det;
  out[14] = (m31 * b01 - m30 * b03 - m32 * b00) * det;
  out[15] = (m20 * b03 - m21 * b01 + m22 * b00) * det;
  return true;
}

/** Minimal perspective camera with cached view, projection, and view-projection matrices. */
export class PerspectiveCamera {
  readonly position = new V3(2, 1.6, 2.5);
  readonly up = new V3(0, 1, 0);
  readonly viewMatrix = createMat4();
  readonly projectionMatrix = createMat4();
  readonly viewProjectionMatrix = createMat4();
  private readonly invViewProj = createMat4();
  private invDirty = true;

  constructor(
    public fov = 50,
    public aspect = 1,
    public near = 0.01,
    public far = 1000,
  ) {
    this.updateProjectionMatrix();
  }

  updateProjectionMatrix(): void {
    mat4Perspective(this.projectionMatrix, this.fov, this.aspect, this.near, this.far);
    mat4Multiply(this.viewProjectionMatrix, this.projectionMatrix, this.viewMatrix);
    this.invDirty = true;
  }

  lookAt(target: V3): void {
    mat4LookAt(this.viewMatrix, this.position, target, this.up);
    mat4Multiply(this.viewProjectionMatrix, this.projectionMatrix, this.viewMatrix);
    this.invDirty = true;
  }

  /** Unprojects an NDC point `(ndcX, ndcY)` into a unit world-space ray from `camera.position`. */
  unprojectRay(ndcX: number, ndcY: number, outOrigin: V3, outDir: V3): void {
    if (this.invDirty) {
      mat4Invert(this.invViewProj, this.viewProjectionMatrix);
      this.invDirty = false;
    }
    const m = this.invViewProj;
    // Unproject point on the far plane (ndcZ = 1) for numerical precision.
    const x = m[0]! * ndcX + m[4]! * ndcY + m[8]! + m[12]!;
    const y = m[1]! * ndcX + m[5]! * ndcY + m[9]! + m[13]!;
    const z = m[2]! * ndcX + m[6]! * ndcY + m[10]! + m[14]!;
    const w = m[3]! * ndcX + m[7]! * ndcY + m[11]! + m[15]!;
    const iw = w !== 0 ? 1 / w : 1;
    outOrigin.copy(this.position);
    outDir.set(x * iw - this.position.x, y * iw - this.position.y, z * iw - this.position.z).normalize();
  }

  /** Projects a world point into NDC and reports its view-space z (negative = in front). */
  projectPoint(px: number, py: number, pz: number, out: { x: number; y: number; z: number; viewZ: number }): void {
    const v = this.viewMatrix;
    out.viewZ = v[2]! * px + v[6]! * py + v[10]! * pz + v[14]!;
    const vp = this.viewProjectionMatrix;
    const cx = vp[0]! * px + vp[4]! * py + vp[8]! * pz + vp[12]!;
    const cy = vp[1]! * px + vp[5]! * py + vp[9]! * pz + vp[13]!;
    const cz = vp[2]! * px + vp[6]! * py + vp[10]! * pz + vp[14]!;
    const cw = vp[3]! * px + vp[7]! * py + vp[11]! * pz + vp[15]!;
    const iw = cw !== 0 ? 1 / cw : NaN;
    out.x = cx * iw;
    out.y = cy * iw;
    out.z = cz * iw;
  }
}

// ---- IEEE-754 float32 -> float16 conversion for packHalf2x16 ----
const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

/** Converts a finite JS number to its IEEE-754 binary16 bit pattern (uint16). */
export function floatToHalf(val: number): number {
  if (!Number.isFinite(val)) return 0;
  _f32[0] = val;
  const x = _u32[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x007fffff;

  if (exp === 0) return sign; // zero / f32 subnormal -> signed zero
  if (exp === 0xff) return sign | 0x7bff; // clamp Inf/NaN to max finite half

  const hExp = exp - 127 + 15;
  if (hExp >= 31) return sign | 0x7bff; // overflow -> ±65504
  if (hExp <= 0) {
    // Subnormal half
    if (hExp < -10) return sign;
    mant |= 0x00800000;
    const shift = 14 - hExp;
    const round = 1 << (shift - 1);
    return sign | ((mant + round) >>> shift);
  }
  // Round-to-nearest-even
  const halfMant = (mant + 0x00001000) >>> 13;
  if (halfMant === 0x400) {
    // Mantissa overflow increments exponent
    const nextExp = hExp + 1;
    return nextExp >= 31 ? sign | 0x7bff : sign | (nextExp << 10);
  }
  return sign | (hExp << 10) | halfMant;
}

/** Packs two floats as GLSL `packHalf2x16(vec2(lo, hi))` into one uint32. */
export function packHalf2x16(lo: number, hi: number): number {
  return (floatToHalf(lo) | (floatToHalf(hi) << 16)) >>> 0;
}

/** Reinterprets a float32 as uint32 (`floatBitsToUint`). */
export function floatToUint32(val: number): number {
  _f32[0] = Number.isFinite(val) ? val : 0;
  return _u32[0]!;
}
