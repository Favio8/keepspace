#pragma once

#include "reconstruction.h"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace keepspace::gs {

struct Vec3 {
    float x = 0, y = 0, z = 0;

    float& operator[](int i) { return i == 0 ? x : (i == 1 ? y : z); }
    float operator[](int i) const { return i == 0 ? x : (i == 1 ? y : z); }
    Vec3 operator+(Vec3 b) const { return {x + b.x, y + b.y, z + b.z}; }
    Vec3 operator-(Vec3 b) const { return {x - b.x, y - b.y, z - b.z}; }
    Vec3 operator*(float b) const { return {x * b, y * b, z * b}; }
    Vec3 operator/(float b) const { return *this * (1.f / b); }
    Vec3& operator+=(Vec3 b) { return *this = *this + b; }
};

inline float dot(Vec3 a, Vec3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
inline Vec3 cross(Vec3 a, Vec3 b) {
    return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}
inline float length(Vec3 a) { return std::sqrt(dot(a, a)); }
inline Vec3 unit(Vec3 a) { return a / std::max(length(a), 1e-12f); }
inline float absMean(Vec3 a) { return (std::abs(a.x) + std::abs(a.y) + std::abs(a.z)) / 3.f; }
inline bool finite(Vec3 a) {
    return std::isfinite(a.x) && std::isfinite(a.y) && std::isfinite(a.z);
}
inline Vec3 clip(Vec3 a, float low, float high) {
    return {std::clamp(a.x, low, high), std::clamp(a.y, low, high), std::clamp(a.z, low, high)};
}
inline float median(std::vector<float>& values) {
    const auto mid = values.begin() + values.size() / 2;
    std::nth_element(values.begin(), mid, values.end());
    return *mid;
}
inline void report(const Progress& progress, double fraction) {
    if (progress) progress(fraction);
}

struct Basis {
    // Columns of a local-to-world rotation. For a camera these are the rows of R_cw.
    Vec3 x{1, 0, 0}, y{0, 1, 0}, z{0, 0, 1};
    Vec3 local(Vec3 v) const { return {dot(x, v), dot(y, v), dot(z, v)}; }
    Vec3 world(Vec3 v) const { return x * v.x + y * v.y + z * v.z; }
    Vec3 operator[](int i) const { return i == 0 ? x : (i == 1 ? y : z); }
};

struct Gaussian {
    Vec3 center, color, scale;
    Basis axes;
    float opacity = 0;
};

struct View {
    const Frame* frame = nullptr;
    int width = 0, height = 0;
    float fx = 0, fy = 0, cx = 0, cy = 0;
    Vec3 eye;
    Basis axes;

    // Integer coordinates are pixel centers, including after downsampling.
    View resized(int longSide) const {
        const float ratio = std::min(1.f, float(longSide) / std::max(width, height));
        View v = *this;
        v.width = std::max(1, int(std::round(width * ratio)));
        v.height = std::max(1, int(std::round(height * ratio)));
        const float sx = float(v.width) / width, sy = float(v.height) / height;
        v.fx *= sx;
        v.fy *= sy;
        v.cx = (cx + 0.5f) * sx - 0.5f;
        v.cy = (cy + 0.5f) * sy - 0.5f;
        return v;
    }

    Vec3 camera(Vec3 p) const { return axes.local(p - eye); }
    Vec3 ray(float u, float v) const { return axes.world({(u - cx) / fx, (v - cy) / fy, 1}); }
    bool project(Vec3 p, float& u, float& v, float& z, float margin = 1.f) const {
        const auto q = camera(p);
        z = q.z;
        if (!(z > 0.02f)) return false;
        u = fx * q.x / z + cx;
        v = fy * q.y / z + cy;
        return u >= margin && v >= margin && u < width - 1 - margin && v < height - 1 - margin;
    }
};

inline Vec3 rgb(const std::uint8_t* pixel) {
    return Vec3{float(pixel[0]), float(pixel[1]), float(pixel[2])} * (1.f / 255);
}

// Call only after project() on an unscaled source view.
inline Vec3 sample(const Frame& frame, float u, float v) {
    const int x = int(u), y = int(v);
    const float dx = u - x, dy = v - y;
    const auto* top = frame.rgb.data() + (y * frame.width + x) * 3;
    const auto* bottom = top + frame.width * 3;
    return (rgb(top) * (1 - dx) + rgb(top + 3) * dx) * (1 - dy) +
           (rgb(bottom) * (1 - dx) + rgb(bottom + 3) * dx) * dy;
}

}  // namespace keepspace::gs
