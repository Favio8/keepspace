#include "reconstruction.h"
#include "gaussian_render.h"
#include "gaussian_seed.h"

#include <cstring>

namespace keepspace {
namespace gs {
namespace {

struct Adam {
    float first = 0, second = 0;

    float direction(float gradient, float correction) {
        first += 0.15f * (gradient - first);
        second += 0.025f * (gradient * gradient - second);
        return -correction * first / (std::sqrt(second) + 1e-4f);
    }
};

struct Optimizer {
    Vec3 anchor, originalScale;
    Basis surface;
    Adam color[3], position[3], shape[3], rotation[3], opacity;
    float beta1 = 1, beta2 = 1;

    explicit Optimizer(const Gaussian& g)
        : anchor(g.center), originalScale(g.scale), surface(g.axes) {}

    void update(Gaussian& g, const Gradient& grad, float rate) {
        if (grad.weight < 0.04f) return;
        beta1 *= 0.85f;
        beta2 *= 0.975f;
        const float bias = std::sqrt(1 - beta2) / (1 - beta1);
        const float norm = 1 / std::max(1.f, grad.weight);
        const float radius = originalScale.x;
        Vec3 shift = surface.local(g.center - anchor) / radius;
        const Vec3 force = surface.local(grad.center) * (radius * norm);
        Vec3 angle;
        for (int i = 0; i < 3; ++i) {
            g.color[i] += 0.021f * rate * color[i].direction(grad.color[i] * norm, bias);
            shift[i] += 0.036f * rate * position[i].direction(force[i] + 0.025f * shift[i], bias);
            const float shapeGrad = grad.logScale[i] * norm + 0.005f * (g.scale[i] / originalScale[i] - 1);
            const float factor = float(std::exp(0.032 * rate * shape[i].direction(shapeGrad, bias)));
            g.scale[i] = std::clamp(g.scale[i] * factor, 0.32f * originalScale[i],
                                    (i == 2 ? 1.35f : 1.85f) * originalScale[i]);
            angle[i] = 0.008f * rate * rotation[i].direction(grad.angle[i] * norm, bias);
        }
        // Preserve the geometric support. In particular do not let an occluded
        // splat float away from a well-constrained plane to fit a single view.
        const float normalLimit = 0.07f + 0.25f * originalScale.z / radius;
        shift.z = std::clamp(shift.z, -normalLimit, normalLimit);
        g.center = anchor + surface.world(shift) * (radius / std::max(1.f, length(shift) / 0.8f));
        g.color = clip(g.color, 0, 1);
        g.opacity = std::clamp(g.opacity + 0.018f * rate *
            opacity.direction(grad.opacity * norm + 0.002f, bias), 0.015f, 0.985f);
        // Small world-space rotation followed by orthonormalization on SO(3).
        const Vec3 x = unit(g.axes.x + cross(angle, g.axes.x));
        const Vec3 z = unit(cross(x, g.axes.y + cross(angle, g.axes.y)));
        g.axes = {x, cross(z, x), z};
    }
};

using Bytes = std::vector<std::uint8_t>;

void appendFloat(Bytes& bytes, float value) {
    static_assert(sizeof(float) == 4);
    std::uint32_t bits;
    std::memcpy(&bits, &value, sizeof(bits));
    for (int i = 0; i < 4; ++i) bytes.push_back(std::uint8_t(bits >> (i * 8)));
}

// Use the largest component as pivot, including rotations very close to pi.
// Return the actual orientation decoded by the viewer for validation.
Basis appendRotation(Bytes& bytes, const Basis& r) {
    const float trace = r.x.x + r.y.y + r.z.z;
    float q[4]{};
    if (trace > 0) {
        q[0] = 1 + trace;
        q[1] = r.y.z - r.z.y;
        q[2] = r.z.x - r.x.z;
        q[3] = r.x.y - r.y.x;
    } else {
        int i = r.x.x >= r.y.y ? 0 : 1;
        if (r.z.z > r[i][i]) i = 2;
        const int j = (i + 1) % 3, k = (i + 2) % 3;
        q[0] = r[j][k] - r[k][j];
        q[i + 1] = 1 + r[i][i] - r[j][j] - r[k][k];
        q[j + 1] = r[i][j] + r[j][i];
        q[k + 1] = r[i][k] + r[k][i];
    }
    float norm = 0;
    for (float f : q) norm += f * f;
    const float scale = 128.f / std::sqrt(norm);
    norm = 0;
    for (float& f : q) {
        const int value = std::clamp(int(std::round(f * scale)), -128, 127);
        bytes.push_back(std::uint8_t(128 + value));
        f = float(value);
        norm += f * f;
    }
    const float w = q[0], x = q[1], y = q[2], z = q[3], s = 2 / norm;
    return {{1 - s * (y*y + z*z), s * (x*y + w*z), s * (x*z - w*y)},
            {s * (x*y - w*z), 1 - s * (x*x + z*z), s * (y*z + w*x)},
            {s * (x*z + w*y), s * (y*z - w*x), 1 - s * (x*x + y*y)}};
}

std::vector<Gaussian> encode(const std::vector<Gaussian>& model, Bytes& bytes) {
    std::vector<Gaussian> packed;
    packed.reserve(model.size());
    bytes.reserve(model.size() * 32);
    for (auto g : model) {
        if (g.opacity < 0.045f) continue;
        if (!finite(g.center) || !finite(g.scale) || !finite(g.color) || !std::isfinite(g.opacity) ||
            !finite(g.axes.x) || !finite(g.axes.y) || !finite(g.axes.z) ||
            !(g.scale.x > 0 && g.scale.y > 0 && g.scale.z > 0))
            throw std::runtime_error("空间细节不稳定。请保持光线均匀，再慢一点拍摄。");
        for (int i = 0; i < 3; ++i) appendFloat(bytes, g.center[i]);
        for (int i = 0; i < 3; ++i) appendFloat(bytes, g.scale[i]);
        const auto channel = [&](float value) {
            const auto byte = std::uint8_t(std::round(255 * std::clamp(value, 0.f, 1.f)));
            bytes.push_back(byte);
            return byte / 255.f;
        };
        for (int i = 0; i < 3; ++i) g.color[i] = channel(g.color[i]);
        g.opacity = channel(g.opacity);
        g.axes = appendRotation(bytes, g.axes);
        packed.push_back(g);
    }
    return packed;
}


// Pick an observed view with spatially distributed support. Preserve OpenCV's
// right / down / forward convention by passing -down as the viewer's up vector.
void openingCamera(const std::vector<View>& views, const std::vector<Gaussian>& model, Result& result) {
    float best = -1;
    std::vector<float> depths;
    for (int i = 0; i < int(views.size()); ++i) {
        const View& v = views[i];
        depths.clear();
        bool seen[16 * 16]{};
        int cells = 0;
        for (const auto& g : model) {
            float x, y, z;
            if (!v.project(g.center, x, y, z)) continue;
            depths.push_back(z);
            const int index = int(y * 16 / v.height) * 16 + int(x * 16 / v.width);
            if (!seen[index]) ++cells;
            seen[index] = true;
        }
        const float score = cells + 32.f * depths.size() / model.size() -
                            6.f * std::abs((i + 0.5f) / views.size() - 0.5f);
        if (depths.empty() || score <= best) continue;
        best = score;
        const auto forward = v.ray((v.width - 1) * 0.5f, (v.height - 1) * 0.5f);
        const auto target = v.eye + forward * median(depths);
        const auto up = unit(cross(unit(forward), cross(v.axes.y * -1.f, unit(forward))));
        result.position = {v.eye.x, v.eye.y, v.eye.z};
        result.target = {target.x, target.y, target.z};
        result.up = {up.x, up.y, up.z};
        result.fov = std::clamp(std::atan(0.5 * v.height / v.fy) * 360.0 / 3.141592653589793, 10., 120.);
    }
    if (best < 0) throw std::runtime_error("找不到合适的观看位置。请保持主体在画面中央重新拍摄。");
}

struct Validation {
    View view;
    std::vector<Vec3> target;
};

void checkpoint(const std::vector<Gaussian>& model, const std::vector<Validation>& validation,
                Raster& raster, int step, Result& best, std::vector<Gaussian>& bestModel) {
    Bytes bytes;
    auto quantized = encode(model, bytes);
    if (quantized.size() < minSeeds) return;
    double error = 0, opacity = 0;
    double signal = 0, prediction = 0, covariance = 0;
    std::size_t count = 0;
    for (const auto& test : validation) {
        raster.forward(test.view, quantized);
        double imageSum[3]{}, renderSum[3]{};
        for (std::size_t i = 0; i < raster.pixels.size(); ++i) {
            const auto& p = raster.pixels[i];
            const Vec3 target = test.target[i], e = p.color - target;
            error += dot(e, e);
            opacity += 1 - p.transmittance;
            for (int c = 0; c < 3; ++c) {
                imageSum[c] += target[c];
                renderSum[c] += p.color[c];
            }
            signal += dot(target, target);
            prediction += dot(p.color, p.color);
            covariance += dot(target, p.color);
        }
        const double n = double(raster.pixels.size());
        for (int c = 0; c < 3; ++c) {
            signal -= imageSum[c] * imageSum[c] / n;
            prediction -= renderSum[c] * renderSum[c] / n;
            covariance -= imageSum[c] * renderSum[c] / n;
        }
        count += raster.pixels.size();
    }
    // Full images, including holes and clear color. Do not inflate PSNR with
    // a model-dependent mask, or accept an empty model against a dark frame.
    if (opacity < 0.055 * count || !std::isfinite(error)) return;
    // A uniform color can fit dark footage or low-amplitude noise to 30+ dB.
    // Require spatial agreement after subtracting each channel's frame mean.
    if (!(signal > 3.0 * count / (255 * 255) && prediction > 0 &&
          covariance > 0.15 * std::sqrt(signal * prediction))) return;
    const double psnr = -10 * std::log10(std::max(1e-10, error / (3 * count)));
    if (psnr <= best.psnr) return;
    best.psnr = psnr;
    best.steps = step;
    best.splats = std::move(bytes);
    bestModel = std::move(quantized);
}

}  // namespace
}  // namespace gs

Result train(const std::vector<Frame>& frames, const Scene& scene, int maxPoints,
             int steps, const Progress& progress) {
    using namespace gs;
    report(progress, 0);
    if (maxPoints < 64 || steps < 1)
        throw std::runtime_error("重建预算过低。请切换到标准画质再试。");
    maxPoints = std::min(maxPoints, 32768);
    steps = std::min(steps, 384);
    auto data = prepare(frames, scene);
    auto model = seedModel(data, maxPoints, progress);
    std::vector<Optimizer> optimizer;
    optimizer.reserve(model.size());
    for (const auto& g : model) optimizer.emplace_back(g);

    std::vector<Validation> validation;
    for (const auto& view : data.validation) {
        const auto reduced = view.resized(320);
        validation.push_back({reduced, targetPixels(reduced)});
    }
    const int side = std::clamp(int(2.6f * std::sqrt(float(model.size()))), 176, 352);
    const int n = int(data.training.size());
    int stride = std::max(1, int(0.618 * n));
    while (std::gcd(stride, n) != 1) ++stride;
    const int interval = std::clamp(steps / 5, 1, 40);
    Raster raster;
    Result best;
    std::vector<Gaussian> bestModel;
    std::vector<Gradient> gradients;
    for (int i = 0; i < steps; ++i) {
        report(progress, 0.32 + 0.65 * i / steps);
        const float fraction = float(i) / steps;
        const int index = (n / 2 + i * stride + i / n) % n;
        const View view = data.training[index].resized(fraction < 0.24f ? side * 2 / 3 : side);
        raster.forward(view, model);
        raster.loss(targetPixels(view), view.width);
        raster.backward(view, model, gradients);
        const float rate = 0.12f + 0.88f * (1 - fraction) * (1 - fraction);
        for (std::size_t k = 0; k < model.size(); ++k)
            optimizer[k].update(model[k], gradients[k], rate);
        if (i == 0 || (i + 1) % interval == 0 || i + 1 == steps) {
            checkpoint(model, validation, raster, i + 1, best, bestModel);
            if (best.steps > 0 && i + 1 - best.steps >= 3 * interval && i + 1 >= 64) break;
        }
    }
    report(progress, 0.97);
    if (best.splats.empty() || best.psnr < 8.5)
        throw std::runtime_error("从其他角度看，重建的画面缺失较多。请让主体占满画面，沿弧线慢慢补拍。");
    openingCamera(data.training, bestModel, best);
    report(progress, 1);
    return best;
}

}  // namespace keepspace
