#pragma once

#include "gaussian_math.h"

namespace keepspace::gs {

// Match the viewer's RGBA8 (display-space) .splat path, including its clear color.
constexpr Vec3 background{11.f / 255, 11.f / 255, 12.f / 255};

struct Gradient {
    Vec3 color, center, logScale, angle;
    float opacity = 0;
    float weight = 0;
};

// Box integration over the source image. One target at a time, no image pyramid
// retained for a 50-frame sequence. The pixel centers agree with View::resized.
inline std::vector<Vec3> targetPixels(const View& view) {
    const Frame& f = *view.frame;
    const float sx = float(f.width) / view.width, sy = float(f.height) / view.height;
    std::vector<Vec3> result(view.width * view.height);
    for (int y = 0; y < view.height; ++y) {
        const float top = sy * y, bottom = std::min(float(f.height), sy * (y + 1));
        for (int x = 0; x < view.width; ++x) {
            const float left = sx * x, right = std::min(float(f.width), sx * (x + 1));
            Vec3 sum;
            for (int j = int(top); j < bottom; ++j) {
                const float h = std::min(bottom, float(j + 1)) - std::max(top, float(j));
                for (int i = int(left); i < right; ++i) {
                    const float w = std::min(right, float(i + 1)) - std::max(left, float(i));
                    sum += rgb(f.rgb.data() + (j * f.width + i) * 3) * (h * w);
                }
            }
            result[y * view.width + x] = sum / (sx * sy);
        }
    }
    return result;
}

struct Projection {
    int id;
    float z, u, v;
    float xx, xy, yy;  // Inverse of the low-pass filtered screen covariance.
    float cutoff;
    int left, right, top, bottom;
};

struct Projector {
    float rx, ry, jx, jy, sx, sy;
    Vec3 u, v, depth;

    Projector(const View& view, const Gaussian& g, Vec3 p) {
        rx = p.x / p.z;
        ry = p.y / p.z;
        const float limX = 0.65f * view.width / view.fx, limY = 0.65f * view.height / view.fy;
        jx = std::clamp(rx, -limX, limX);
        jy = std::clamp(ry, -limY, limY);
        sx = view.fx / p.z;
        sy = view.fy / p.z;
        for (int i = 0; i < 3; ++i) {
            const Vec3 d = view.axes.local(g.axes[i] * g.scale[i]);
            u[i] = sx * (d.x - jx * d.z);
            v[i] = sy * (d.y - jy * d.z);
            depth[i] = d.z;
        }
    }
};

inline bool footprint(const View& view, const Gaussian& g, Projection& out) {
    const Vec3 p = view.camera(g.center);
    if (!(p.z > 0.005f) || g.opacity < 1.f / 255) return false;
    const float u = view.fx * p.x / p.z + view.cx, v = view.fy * p.y / p.z + view.cy;
    if (u < -view.width || u > 2 * view.width || v < -view.height || v > 2 * view.height)
        return false;
    const Projector j(view, g, p);
    float a = dot(j.u, j.u) + 0.3f, b = dot(j.u, j.v), d = dot(j.v, j.v) + 0.3f;
    const float cutoff = 2 * std::log(g.opacity * 255);
    const float limit = 0.35f * std::max(view.width, view.height);
    // Extremely close views: clamp both principal radii like splatShaders.ts.
    if ((a + d) * cutoff > limit * limit) {
        const float mid = 0.5f * (a + d), diff = 0.5f * (a - d);
        const float r = std::sqrt(diff * diff + b * b);
        const float maxVariance = limit * limit / cutoff;
        if (mid + r > maxVariance) {
            const float minor = std::min(mid - r, maxVariance);
            const float factor = (maxVariance - minor) / std::max(2 * r, 1e-10f);
            a = 0.5f * (maxVariance + minor) + factor * diff;
            d = 0.5f * (maxVariance + minor) - factor * diff;
            b *= factor;
        }
    }
    const float det = a * d - b * b;
    if (!(det > 1e-8f && std::isfinite(det))) return false;
    const float dx = std::sqrt(a * cutoff), dy = std::sqrt(d * cutoff);
    out.u = u;
    out.v = v;
    out.z = p.z;
    out.xx = d / det;
    out.xy = -b / det;
    out.yy = a / det;
    out.cutoff = cutoff;
    out.left = std::max(0, int(std::ceil(u - dx)));
    out.right = std::min(view.width - 1, int(std::floor(u + dx)));
    out.top = std::max(0, int(std::ceil(v - dy)));
    out.bottom = std::min(view.height - 1, int(std::floor(v + dy)));
    return out.left <= out.right && out.top <= out.bottom;
}

struct ScreenGradient {
    float u = 0, v = 0;
    float xx = 0, xy = 0, yy = 0;  // Twice the symmetric covariance gradient.
    float logOpacity = 0;
};

// Differentiate J R diag(s) both through the 3D shape and through J(p).
// Depth sorting, support bounds and the viewer's extreme close-up cap are
// discrete rendering safeguards and are held fixed for a gradient step.
inline void backProject(const View& view, const Gaussian& g, const ScreenGradient& d, Gradient& grad) {
    const Vec3 p = view.camera(g.center);
    const Projector j(view, g, p);
    const Vec3 du = j.u * d.xx + j.v * d.xy, dv = j.u * d.xy + j.v * d.yy;
    const float gx = j.sx * (d.u - (j.jx == j.rx ? dot(du, j.depth) / p.z : 0));
    const float gy = j.sy * (d.v - (j.jy == j.ry ? dot(dv, j.depth) / p.z : 0));
    const float gz = -gx * j.rx - gy * j.ry - (dot(j.u, du) + dot(j.v, dv)) / p.z;
    grad.center = view.axes.world({gx, gy, gz});
    grad.opacity = d.logOpacity / g.opacity;
    for (int i = 0; i < 3; ++i) {
        grad.logScale[i] = j.u[i] * du[i] + j.v[i] * dv[i];
        const float x = j.sx * du[i], y = j.sy * dv[i];
        const Vec3 axisGrad = view.axes.world({x, y, -j.jx * x - j.jy * y});
        grad.angle += cross(g.axes[i] * g.scale[i], axisGrad);
    }
}


struct Pixel {
    Vec3 color;
    float transmittance = 1;
    Vec3 gradient;
    float remaining = 0;
};

// exp(-r²/2) is evaluated twice per covered pixel. Split off multiples of
// 1/32, then evaluate the remainder on [-1/32, 0] with < 3e-10 truncation
// error. This avoids millions of libm calls without quantizing the gradient.
inline float falloff(float r2) {
    static const auto factors = [] {
        std::array<float, 193> f{};
        for (int i = 0; i <= 192; ++i) f[i] = float(std::exp(-i / 32.0));
        return f;
    }();
    // The shader cutoff guarantees r² <= 2 ln 255 < 12.
    const int i = std::clamp(int(16 * r2), 0, 192);
    const float x = i * (1.f / 32) - 0.5f * r2;
    return factors[i] * (1 + x * (1 + x * (0.5f + x * (1.f / 6 + x * (1.f / 24)))));
}

class Raster {
public:
    std::vector<Pixel> pixels;

    void forward(const View& view, const std::vector<Gaussian>& model) {
        pixels.assign(view.width * view.height, {});
        order.clear();
        order.reserve(model.size());
        std::int64_t work = 0;
        for (int i = 0; i < int(model.size()); ++i) {
            Projection p{};
            p.id = i;
            if (!footprint(view, model[i], p)) continue;
            work += (p.right - p.left + 1) * (p.bottom - p.top + 1);
            order.push_back(p);
        }
        if (work > 20000000)
            throw std::runtime_error("画面中重叠的细节过多。请拉开一点拍摄距离，再用较低画质重试。");
        std::sort(order.begin(), order.end(), [](const Projection& a, const Projection& b) {
            return a.z != b.z ? a.z < b.z : a.id < b.id;
        });
        for (const Projection& p : order) shade<false>(view, model[p.id], p, nullptr);
        for (auto& pixel : pixels) pixel.color += background * pixel.transmittance;
    }

    // Robust RGB loss plus a small finite-difference term on local contrast.
    // The returned sum is useful for numerical gradient checks.
    double loss(const std::vector<Vec3>& target, int width) {
        double total = 0;
        for (int i = 0; i < int(pixels.size()); ++i) {
            auto& pixel = pixels[i];
            const Vec3 error = pixel.color - target[i];
            const float e2 = dot(error, error), norm = std::sqrt(e2 / 3 + 0.0016f);
            total += 3 * (norm - 0.04f) + 1.5f * e2;
            pixel.gradient = error * (1.f / norm + 3);
            const auto edge = [&](int other) {
                const Vec3 diff = error - (pixels[other].color - target[other]);
                total += 0.5f * dot(diff, diff);
                pixel.gradient += diff;
                pixels[other].gradient += diff * -1.f;
            };
            if (i % width) edge(i - 1);
            if (i >= width) edge(i - width);
        }
        return total;
    }

    void backward(const View& view, const std::vector<Gaussian>& model, std::vector<Gradient>& grads) {
        grads.assign(model.size(), {});
        for (auto& pixel : pixels) {
            pixel.remaining = dot(pixel.color, pixel.gradient);
            pixel.transmittance = 1;
        }
        for (const Projection& p : order) shade<true>(view, model[p.id], p, &grads[p.id]);
    }

private:
    std::vector<Projection> order;

    // Replay front-to-back instead of storing a per-pixel contribution list.
    // Remaining = g . [T(a c + (1-a) C_behind)]. Therefore
    // dL/da = (T g.c - Remaining)/(1-a). Only one scalar of history per pixel.
    template<bool backward>
    void shade(const View& view, const Gaussian& g, const Projection& p, Gradient* grad) {
        ScreenGradient d;
        for (int y = p.top; y <= p.bottom; ++y) {
            const float dy = y - p.v;
            Pixel* row = pixels.data() + y * view.width;
            for (int x = p.left; x <= p.right; ++x) {
                Pixel& px = row[x];
                if (px.transmittance < 0.0005f) continue;
                const float dx = x - p.u;
                const float hx = p.xx * dx + p.xy * dy, hy = p.xy * dx + p.yy * dy;
                const float r2 = dx * hx + dy * hy;
                if (r2 > p.cutoff) continue;
                const float alpha = g.opacity * falloff(r2);
                const float weight = px.transmittance * alpha;
                if constexpr (backward) {
                    const float dc = dot(px.gradient, g.color);
                    const float dl = alpha * (px.transmittance * dc - px.remaining) / (1 - alpha);
                    grad->color += px.gradient * weight;
                    grad->weight += weight;
                    px.remaining -= weight * dc;
                    d.logOpacity += dl;
                    d.u += dl * hx;
                    d.v += dl * hy;
                    d.xx += dl * hx * hx;
                    d.xy += dl * hx * hy;
                    d.yy += dl * hy * hy;
                } else {
                    px.color += g.color * weight;
                }
                px.transmittance *= 1 - alpha;
            }
        }
        if constexpr (backward) backProject(view, g, d, *grad);
    }
};

}  // namespace keepspace::gs
