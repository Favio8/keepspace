/**
 * WebGL2 (GLSL 3.00 ES) 3D Gaussian Splatting shaders.
 * Vertex: projects each 3D covariance to a 2D screen-space ellipse (EWA, Zwicker et al. /
 * Kerbl et al. 2023), eigen-decomposes it and expands an instanced quad along its axes.
 * Fragment: elliptical Gaussian falloff exp(-½ r²), premultiplied alpha, back-to-front blend.
 *
 * Color follows the Brush / gsplat / INRIA forward pass exactly: base = 0.5 + SH_C0 · f_dc
 * (decoded from the SPZ DC byte, never clamped on its own), plus real SH bands of degree 1–3
 * (Sloan's real spherical harmonics, dir = splat − eye), then a lower clamp only (max(rgb, 0)).
 *
 * Robustness (mobile GPUs):
 * - Kerbl §4 Jacobian clamp: tx/tz, ty/tz limited to ±1.3·tan(fov/2) so splats near the
 *   frustum edge / near plane cannot explode into screen-wide streaks.
 * - Culling: behind / near the camera, outside near/far, coarse 3× clip pre-cull, invisible
 *   (α < 1/255), then an exact screen-space bounding-box test of the projected ellipse, so
 *   large splats whose center is off-screen still draw their visible part (no edge popping).
 * - Screen radius capped at 35% of the larger viewport side (no 5,800 px quads on a
 *   1840×2800 tablet).
 * - Quad extent shrinks with opacity (translucent splats cover fewer pixels).
 * 顶点着色器：3D 协方差 → 屏幕 2D 椭圆（雅可比视锥截断 + 包围盒剔除 + 半径上限）；完整 SH0–3 着色。
 */

/**
 * Quad half-extent in standard deviations: sqrt(2 ln 255) ≈ 3.33σ, where an opaque splat's
 * falloff exp(-½r²) drops below 1/255 (Brush / gsplat use the same r² ≤ 2 ln 255 ≈ 11.08 cut).
 */
export const QUAD_SIGMA = Math.sqrt(2 * Math.log(255));

/**
 * Data texture width. Texel addressing in the vertex shader uses `i & 2047, i >> 11`
 * (no integer division / modulo on mobile GPUs), so this must stay a power of two.
 */
export const TEX_WIDTH = 2048;
export const TEX_WIDTH_SHIFT = 11;
if (TEX_WIDTH !== 1 << TEX_WIDTH_SHIFT) throw new Error("TEX_WIDTH must equal 1 << TEX_WIDTH_SHIFT");

/** Max screen-space std-dev as a fraction of max(viewport.x, viewport.y). */
export const MAX_RADIUS_FRACTION = 0.35;

/** Real SH constants (INRIA `sh_utils.py`, Brush `sh.wgsl`, gsplat `eval_sh`). */
export const SH_C0 = 0.28209479177387814;
export const SH_C1 = 0.4886025119029199;
export const SH_C2 = [1.0925484305920792, -1.0925484305920792, 0.31539156525252005, -1.0925484305920792, 0.5462742152960396] as const;
export const SH_C3 = [
  -0.5900435899266435, 2.890611442640554, -0.4570457994644658, 0.3731763325901154,
  -0.4570457994644658, 1.445305721320277, -0.5900435899266435,
] as const;

const f = (v: number): string => v.toPrecision(17);

export const splatVertexShader = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

uniform sampler2D uCenters;
uniform sampler2D uCovariances;
uniform sampler2D uColors;
// SH bands 1..15 as RGBA32UI: each texel = 16 SH bytes (4 per uint, little-endian), uShDegree
// texels per splat (degree 1: 9 B → 1 texel, 2: 24 B → 2, 3: 45 B → 3). Byte → (b - 128) / 128.
// SH0 scenes bind a 1×1 dummy and set uShDegree = 0, so they never fetch it.
uniform usampler2D uSh;
uniform int uShDegree;
// 1.0: colors hold the SPZ DC byte (b / 255 = f_dc · 0.15 + 0.5); 0.0: direct display color.
uniform float uColorDomain;
// Camera position in the mesh's local (splat) frame.
uniform vec3 uCameraPos;

uniform vec2 uViewport;
uniform vec2 uFocal;
uniform float uOpacity;
// 1.0 for SPZ FLAG_ANTIALIASED (Mip-Splatting style) scenes: compensate opacity for the low-pass.
uniform float uAntialiased;

in float splatIndex;

out vec4 vColor;
out vec2 vPosition;

const vec4 CULLED = vec4(0.0, 0.0, 2.0, 1.0);
const float SH_C0 = ${f(SH_C0)};
const float SH_C1 = ${f(SH_C1)};

ivec2 texCoord(int i) {
  return ivec2(i & ${TEX_WIDTH - 1}, i >> ${TEX_WIDTH_SHIFT});
}

// Four packed SH bytes → four dequantized coefficients.
vec4 shWord(uint w) {
  return vec4((uvec4(w) >> uvec4(0u, 8u, 16u, 24u)) & 0xFFu) / 128.0 - 1.0;
}

// Adds the view-dependent SH bands (degree 1..uShDegree) for direction d = normalize(splat - eye).
// Coefficient k (3DGS f_rest index) occupies bytes 3k..3k+2 of the splat's SH block.
vec3 evalSh(int idx, vec3 d) {
  float x = d.x, y = d.y, z = d.z;
  int base = idx * uShDegree;
  uvec4 t0 = texelFetch(uSh, texCoord(base), 0);
  vec4 w0 = shWord(t0.x), w1 = shWord(t0.y), w2 = shWord(t0.z), w3 = shWord(t0.w);
  vec3 k0 = w0.xyz, k1 = vec3(w0.w, w1.xy), k2 = vec3(w1.zw, w2.x);
  vec3 c = SH_C1 * (-y * k0 + z * k1 - x * k2);
  if (uShDegree < 2) return c;

  uvec4 t1 = texelFetch(uSh, texCoord(base + 1), 0);
  vec4 w4 = shWord(t1.x), w5 = shWord(t1.y), w6 = shWord(t1.z), w7 = shWord(t1.w);
  vec3 k3 = w2.yzw, k4 = w3.xyz, k5 = vec3(w3.w, w4.xy), k6 = vec3(w4.zw, w5.x), k7 = w5.yzw;
  float xx = x * x, yy = y * y, zz = z * z;
  float xy = x * y, yz = y * z, xz = x * z;
  c += ${f(SH_C2[0])} * xy * k3
     + ${f(SH_C2[1])} * yz * k4
     + ${f(SH_C2[2])} * (2.0 * zz - xx - yy) * k5
     + ${f(SH_C2[3])} * xz * k6
     + ${f(SH_C2[4])} * (xx - yy) * k7;
  if (uShDegree < 3) return c;

  uvec4 t2 = texelFetch(uSh, texCoord(base + 2), 0);
  vec4 w8 = shWord(t2.x), w9 = shWord(t2.y), w10 = shWord(t2.z), w11 = shWord(t2.w);
  vec3 k8 = w6.xyz, k9 = vec3(w6.w, w7.xy), k10 = vec3(w7.zw, w8.x), k11 = w8.yzw;
  vec3 k12 = w9.xyz, k13 = vec3(w9.w, w10.xy), k14 = vec3(w10.zw, w11.x);
  c += ${f(SH_C3[0])} * y * (3.0 * xx - yy) * k8
     + ${f(SH_C3[1])} * xy * z * k9
     + ${f(SH_C3[2])} * y * (4.0 * zz - xx - yy) * k10
     + ${f(SH_C3[3])} * z * (2.0 * zz - 3.0 * xx - 3.0 * yy) * k11
     + ${f(SH_C3[4])} * x * (4.0 * zz - xx - yy) * k12
     + ${f(SH_C3[5])} * z * (xx - yy) * k13
     + ${f(SH_C3[6])} * x * (xx - 3.0 * yy) * k14;
  return c;
}

void main() {
  int idx = int(splatIndex + 0.5);
  vec3 center = texelFetch(uCenters, texCoord(idx), 0).xyz;
  vec4 viewCenter = modelViewMatrix * vec4(center, 1.0);
  // Behind or practically on the camera plane.
  if (viewCenter.z > -0.05) {
    gl_Position = CULLED;
    return;
  }
  vec4 clipCenter = projectionMatrix * viewCenter;
  // Coarse pre-cull only (cheap, before any texture fetch beyond the center): the exact
  // per-splat screen bounding-box test below decides for anything within 3× the frustum.
  float clipBound = 3.0 * clipCenter.w;
  if (abs(clipCenter.z) > clipCenter.w || clipCenter.x < -clipBound || clipCenter.x > clipBound
      || clipCenter.y < -clipBound || clipCenter.y > clipBound) {
    gl_Position = CULLED;
    return;
  }

  vec4 color = texelFetch(uColors, texCoord(idx), 0);
  float alpha = color.a * uOpacity;
  if (alpha < 1.0 / 255.0) {
    gl_Position = CULLED;
    return;
  }

  vec4 covA = texelFetch(uCovariances, texCoord(idx * 2), 0);
  vec4 covB = texelFetch(uCovariances, texCoord(idx * 2 + 1), 0);
  mat3 Vrk = mat3(
    covA.x, covA.y, covA.z,
    covA.y, covA.w, covB.x,
    covA.z, covB.x, covB.y
  );

  // Kerbl et al. §4: clamp the point used for the Jacobian to 1.3× the half-FOV tangent.
  float z = viewCenter.z;
  float limX = 1.3 * (0.5 * uViewport.x / uFocal.x);
  float limY = 1.3 * (0.5 * uViewport.y / uFocal.y);
  float tx = clamp(viewCenter.x / z, -limX, limX) * z;
  float ty = clamp(viewCenter.y / z, -limY, limY) * z;
  float invZ2 = 1.0 / (z * z);
  mat3 J = mat3(
    uFocal.x / z, 0.0, -(uFocal.x * tx) * invZ2,
    0.0, uFocal.y / z, -(uFocal.y * ty) * invZ2,
    0.0, 0.0, 0.0
  );
  mat3 W = transpose(mat3(modelViewMatrix));
  mat3 T = W * J;
  mat3 cov2D = transpose(T) * Vrk * T;

  // Low-pass filter: every splat covers at least ~1 pixel (anti-aliasing).
  float a0 = cov2D[0][0];
  float d0 = cov2D[1][1];
  float b = cov2D[0][1];
  float a = a0 + 0.3;
  float d = d0 + 0.3;
  float det = a * d - b * b;
  if (uAntialiased > 0.5) {
    alpha *= sqrt(max(a0 * d0 - b * b, 0.0) / max(det, 1e-12));
    if (alpha < 1.0 / 255.0) {
      gl_Position = CULLED;
      return;
    }
  }

  float mid = 0.5 * (a + d);
  float radius = sqrt(max(mid * mid - det, 0.0));
  float lambda1 = mid + radius;
  float lambda2 = mid - radius;
  if (lambda2 <= 0.0) {
    gl_Position = CULLED;
    return;
  }

  // Tighten the quad to where alpha·exp(-½r²) still reaches 1/255: translucent splats need far
  // fewer σ than QUAD_SIGMA, which cuts overdraw / fill-rate on layered Brush scenes without
  // changing a single visible pixel (the fragment shader discards below 1/255 anyway).
  float extent = min(${QUAD_SIGMA.toFixed(6)}, sqrt(2.0 * log(max(alpha * 255.0, 1.0))));

  // Exact screen-space cull: the ellipse's axis-aligned half-extents are extent·sqrt(Σxx, Σyy)
  // pixels. Drop the splat only when that box lies completely outside the viewport.
  vec2 ndcCenter = clipCenter.xy / clipCenter.w;
  vec2 halfNdc = 2.0 * extent * sqrt(vec2(a, d)) / uViewport;
  if (any(greaterThan(abs(ndcCenter) - halfNdc, vec2(1.0)))) {
    gl_Position = CULLED;
    return;
  }

  float maxR = max(uViewport.x, uViewport.y) * ${MAX_RADIUS_FRACTION.toFixed(2)};
  float r1 = min(sqrt(lambda1), maxR);
  float r2 = min(sqrt(lambda2), maxR);
  vec2 axis1 = abs(b) > 1e-7 ? normalize(vec2(b, lambda1 - a)) : (a >= d ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 axis2 = vec2(-axis1.y, axis1.x);
  vec2 corner = position.xy * (extent / ${QUAD_SIGMA.toFixed(6)});

  // Base color: unclamped SH DC decode (range [-0.44, 1.44]) or direct display color.
  vec3 rgb = uColorDomain > 0.5 ? 0.5 + SH_C0 * (color.rgb - 0.5) / 0.15 : color.rgb;
  if (uShDegree > 0) rgb += evalSh(idx, normalize(center - uCameraPos));
  // Lower clamp only, exactly like Brush / gsplat: the upper end saturates once, in the final
  // RGBA16F composite (8-bit fallback: in the blend).
  rgb = max(rgb, 0.0);

  vColor = vec4(rgb, alpha);
  vPosition = corner;

  vec2 offsetPx = corner.x * r1 * axis1 + corner.y * r2 * axis2;
  vec2 ndc = ndcCenter + 2.0 * offsetPx / uViewport;
  gl_Position = vec4(ndc, clipCenter.z / clipCenter.w, 1.0);
}
`;

export const splatFragmentShader = /* glsl */ `
precision highp float;

in vec4 vColor;
in vec2 vPosition;

layout(location = 0) out vec4 fragColor;

void main() {
  float r2 = dot(vPosition, vPosition);
  if (r2 > ${(QUAD_SIGMA * QUAD_SIGMA).toFixed(4)}) discard;
  float alpha = vColor.a * exp(-0.5 * r2);
  if (alpha < 1.0 / 255.0) discard;
  fragColor = vec4(vColor.rgb * alpha, alpha);
}
`;
