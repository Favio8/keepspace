/**
 * WebGL2 (GLSL 3.00 ES) 3D Gaussian Splatting shaders.
 * Vertex: projects each 3D covariance to a 2D screen-space ellipse (EWA, Zwicker et al. /
 * Kerbl et al. 2023), eigen-decomposes it and expands an instanced quad along its axes.
 * Fragment: elliptical Gaussian falloff exp(-½ r²), premultiplied alpha, back-to-front blend.
 *
 * Robustness (mobile GPUs):
 * - Kerbl §4 Jacobian clamp: tx/tz, ty/tz limited to ±1.3·tan(fov/2) so splats near the
 *   frustum edge / near plane cannot explode into screen-wide streaks.
 * - Early cull: behind/near the camera, outside near/far, invisible (α < 1/255), sub-pixel.
 * - Screen radius capped at 35% of the larger viewport side (no 5,800 px quads on a
 *   1840×2800 tablet).
 * - Quad extent shrinks with opacity (translucent splats cover fewer pixels).
 * 顶点着色器：3D 协方差 → 屏幕 2D 椭圆（雅可比视锥截断 + 早剔除 + 半径上限）；片元：椭圆高斯衰减。
 */

/** Quad half-extent in standard deviations (2.83σ ≈ sqrt(8) keeps 99.97% of the energy). */
export const QUAD_SIGMA = Math.sqrt(8);

/**
 * Data texture width. Texel addressing in the vertex shader uses `i & 2047, i >> 11`
 * (no integer division / modulo on mobile GPUs), so this must stay a power of two.
 */
export const TEX_WIDTH = 2048;
export const TEX_WIDTH_SHIFT = 11;
if (TEX_WIDTH !== 1 << TEX_WIDTH_SHIFT) throw new Error("TEX_WIDTH must equal 1 << TEX_WIDTH_SHIFT");

/** Max screen-space std-dev as a fraction of max(viewport.x, viewport.y). */
export const MAX_RADIUS_FRACTION = 0.35;

export const splatVertexShader = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uCenters;
uniform sampler2D uCovariances;
uniform sampler2D uColors;
// Degree-1 SH: 3 RGBA8 texels per splat (bands y, z, x in .rgb), quantized (byte - 128) / 128.
// SH0 scenes bind a 1×1 dummy and set uHasSh1 = 0, so they never sample it.
uniform sampler2D uSh1;
uniform float uHasSh1;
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

ivec2 texCoord(int i) {
  return ivec2(i & ${TEX_WIDTH - 1}, i >> ${TEX_WIDTH_SHIFT});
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
  float clipBound = 1.2 * clipCenter.w;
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
  float maxR = max(uViewport.x, uViewport.y) * ${MAX_RADIUS_FRACTION.toFixed(2)};
  float r1 = min(sqrt(lambda1), maxR);
  float r2 = min(sqrt(lambda2), maxR);
  if (r1 < 0.25) {
    gl_Position = CULLED;
    return;
  }
  vec2 axis1 = abs(b) > 1e-7 ? normalize(vec2(b, lambda1 - a)) : (a >= d ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 axis2 = vec2(-axis1.y, axis1.x);

  // Tighten the quad to where alpha·exp(-½r²) still reaches 1/255: translucent splats need far
  // fewer σ than QUAD_SIGMA, which cuts overdraw / fill-rate on layered Brush scenes without
  // changing a single visible pixel (the fragment shader discards below 1/255 anyway).
  float extent = min(${QUAD_SIGMA.toFixed(6)}, sqrt(2.0 * log(max(alpha * 255.0, 1.0))));
  vec2 corner = position.xy * (extent / ${QUAD_SIGMA.toFixed(6)});

  vec3 rgb = color.rgb;
  if (uHasSh1 > 0.5) {
    // View-dependent color (3DGS degree 1): c += C1 · (-y·sh0 + z·sh1 - x·sh2), dir = splat - eye.
    const float SH_C1 = 0.4886025119029199;
    vec3 dir = normalize(center - uCameraPos);
    vec3 sh0 = (texelFetch(uSh1, texCoord(idx * 3), 0).rgb * 255.0 - 128.0) / 128.0;
    vec3 sh1 = (texelFetch(uSh1, texCoord(idx * 3 + 1), 0).rgb * 255.0 - 128.0) / 128.0;
    vec3 sh2 = (texelFetch(uSh1, texCoord(idx * 3 + 2), 0).rgb * 255.0 - 128.0) / 128.0;
    rgb = clamp(rgb + SH_C1 * (-dir.y * sh0 + dir.z * sh1 - dir.x * sh2), 0.0, 1.0);
  }

  vColor = vec4(rgb, alpha);
  vPosition = corner;

  vec2 offsetPx = corner.x * r1 * axis1 + corner.y * r2 * axis2;
  vec2 ndc = clipCenter.xy / clipCenter.w + 2.0 * offsetPx / uViewport;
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
  if (r2 > 8.0) discard;
  float alpha = vColor.a * exp(-0.5 * r2);
  if (alpha < 1.0 / 255.0) discard;
  fragColor = vec4(vColor.rgb * alpha, alpha);
}
`;
