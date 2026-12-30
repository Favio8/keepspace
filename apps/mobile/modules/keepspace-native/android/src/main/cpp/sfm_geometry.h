#pragma once

#include "reconstruction.h"

#include <opencv2/calib3d.hpp>
#include <opencv2/imgproc.hpp>

#include <algorithm>
#include <cmath>
#include <limits>
#include <numeric>
#include <stdexcept>
#include <utility>

namespace keepspace::sfm {

using V = cv::Vec3d;
using M = cv::Matx33d;
using Pixel = cv::Point2f;

constexpr int kMinViews = 8;
constexpr int kMinPose = 28;
constexpr double kInlier = 2.35;
constexpr double kRad = CV_PI / 180.;

inline double sqr(double value) { return value * value; }

template <class T>
inline T quantile(std::vector<T>& values, double q) {
    auto p = values.begin() + static_cast<int>((values.size() - 1) * q);
    std::nth_element(values.begin(), p, values.end());
    return *p;
}

struct Calibration {
    int width, height;
    double f;

    int edge() const { return std::max(width, height); }
    double cx() const { return (width - 1.) / 2.; }
    double cy() const { return (height - 1.) / 2.; }
    M matrix() const { return M(f, 0., cx(), 0., f, cy(), 0., 0., 1.); }
    V unproject(Pixel u) const { return V((u.x - cx()) / f, (u.y - cy()) / f, 1.); }
    cv::Point2d project(V q) const {
        double s = f / q[2];
        return {cx() + s * q[0], cy() + s * q[1]};
    }
};

struct Pose {
    M r = M::eye();
    V t{0., 0., 0.};
    bool known = false;

    V center() const { return -(r.t() * t); }
    V apply(V x) const { return r * x + t; }
};

struct Observation {
    int view;
    Pixel pixel;
};

struct Feature {
    int track;
    Pixel pixel;
};

struct View {
    int source = -1;
    cv::Mat gray;
    std::vector<Feature> features;
};

struct Track {
    std::vector<Observation> obs;
    V xyz{0., 0., 0.};
    int support = 0;
};

struct Map {
    Calibration k;
    std::vector<View> views;
    std::vector<Pose> poses;
    std::vector<Track> tracks;
    int origin = -1;
    int scaleView = -1;
    int registered = 0;

    explicit Map(const Frame& frame)
        : k{frame.width, frame.height, 0.9 * std::max(frame.width, frame.height)} {}
};

// A cluster of correct matches in a small corner cannot constrain the whole view.
struct Coverage {
    unsigned int cells = 0;
    double left = 1., top = 1., right = 0., bottom = 0.;

    void add(Pixel u, const Calibration& k) {
        double x = u.x / k.width, y = u.y / k.height;
        left = std::min(left, x);
        right = std::max(right, x);
        top = std::min(top, y);
        bottom = std::max(bottom, y);
        int a = std::clamp(int(x * 6), 0, 5), b = std::clamp(int(y * 4), 0, 3);
        cells |= 1u << (b * 6 + a);
    }

    int count() const {
        int n = 0;
        for (auto bits = cells; bits; bits &= bits - 1) ++n;
        return n;
    }

    bool enough() const {
        return count() >= 5 && right - left >= 0.22 && bottom - top >= 0.22 &&
               (right - left) * (bottom - top) >= 0.10;
    }
};

inline double error2(const Calibration& k, const Pose& pose, V x, Pixel u) {
    V q = pose.apply(x);
    if (!(q[2] > 1e-6)) return std::numeric_limits<double>::infinity();
    cv::Point2d p = k.project(q);
    return sqr(p.x - u.x) + sqr(p.y - u.y);
}

// The ray direction has camera-space z = 1. The line parameter is the
// camera-space depth, so the sign test also works on oblique rays.
struct Ray {
    V center, direction;
    int view;
    Pixel pixel;
};

inline Ray ray(const Calibration& k, const Pose& p, Observation o) {
    return {p.center(), p.r.t() * k.unproject(o.pixel), o.view, o.pixel};
}

inline double intersection(const Ray& a, const Ray& b, V& xyz) {
    const V delta = b.center - a.center;
    const double aa = a.direction.dot(a.direction), bb = b.direction.dot(b.direction);
    const double ab = a.direction.dot(b.direction);
    const double det = aa * bb - ab * ab;
    if (det < 1e-8 || ab <= 0.) return 0.;
    const double ad = a.direction.dot(delta), bd = b.direction.dot(delta);
    const double za = (bb * ad - ab * bd) / det, zb = (ab * ad - aa * bd) / det;
    if (!(za > 1e-6 && zb > 1e-6)) return 0.;
    xyz = (a.center + a.direction * za + b.center + b.direction * zb) * 0.5;
    return std::sqrt(det / (aa * bb));  // sine of triangulation angle
}

// Refit with Huber-weighted pixel residuals. Use the same calibrated camera
// model here and in joint bundle adjustment.
inline int refinePoint(const Map& map, const Ray* rays, int n, V& x, double cutoff, int steps) {
    int used = 0;
    for (int it = 0; it < steps; ++it) {
        M h = M::zeros();
        V g(0., 0., 0.);
        used = 0;
        for (int j = 0; j < n; ++j) {
            const auto& p = map.poses[rays[j].view];
            V q = p.apply(x);
            if (!(q[2] > 1e-6)) continue;
            cv::Point2d u = map.k.project(q);
            double dx = rays[j].pixel.x - u.x, dy = rays[j].pixel.y - u.y;
            double e2 = dx * dx + dy * dy;
            if (!(e2 < sqr(cutoff * (it == 0 ? 1.6 : 1.)))) continue;
            double s = map.k.f / q[2];
            V du(s, 0., -s * q[0] / q[2]), dv(0., s, -s * q[1] / q[2]);
            V a = p.r.t() * du, b = p.r.t() * dv;
            double w = e2 > 1. ? 1. / std::sqrt(e2) : 1.;
            h += w * (a * a.t() + b * b.t());
            g += w * (a * dx + b * dy);
            ++used;
        }
        if (used < 2) return 0;
        V step = h.inv(cv::DECOMP_CHOLESKY) * g;
        x += step;
        if (step.dot(step) < 1e-13) break;
    }
    return used;
}

inline int farthest(const Ray* rays, int n, int from) {
    int best = from;
    double distance = 0.;
    for (int j = 0; j < n; ++j) {
        V delta = rays[j].center - rays[from].center;
        if (delta.dot(delta) > distance) {
            distance = delta.dot(delta);
            best = j;
        }
    }
    return best;
}

constexpr int kMaxViews = 64;

// Ordered tracks can contain a short bad tail after an occlusion. Try a
// second baseline inside the track before discarding all its measurements.
inline int triangulate(const Map& map, Track& track, bool finalPass) {
    std::array<Ray, kMaxViews> rays;
    int n = 0;
    for (auto o : track.obs) {
        const auto& pose = map.poses[o.view];
        if (pose.known) rays[n++] = ray(map.k, pose, o);
    }
    if (n < (finalPass ? 3 : 2)) return 0;
    int a = farthest(rays.data(), n, 0), b = farthest(rays.data(), n, a);
    const double minAngle = (finalPass ? 1.25 : 0.9) * kRad;
    const double maxError = finalPass ? 1.9 : kInlier;
    int best = 0;
    V bestX;
    for (int trial = 0; trial < 3; ++trial) {
        V x;
        if (trial == 0) {
            if (intersection(rays[a], rays[b], x) < minAngle) continue;
        } else if (trial == 1) {
            if (!track.support) continue;
            x = track.xyz;
        } else {
            if (n < 5 || intersection(rays[n / 5], rays[n - 1 - n / 5], x) < minAngle) continue;
        }
        if (refinePoint(map, rays.data(), n, x, maxError, finalPass ? 4 : 2) < 2) continue;
        int count = 0;
        for (int i = 0; i < n; ++i) {
            const auto& r = rays[i];
            if (error2(map.k, map.poses[r.view], x, r.pixel) <= sqr(maxError)) ++count;
        }
        if (count > best) {
            best = count;
            bestX = x;
        }
        if (5 * best >= 4 * n) break;
    }
    if (best < (finalPass ? 3 : 2) || best * 2 < n) return 0;
    // Do not credit parallax from a rejected observation or a returning camera.
    int m = 0;
    for (int i = 0; i < n; ++i) {
        const auto& r = rays[i];
        if (error2(map.k, map.poses[r.view], bestX, r.pixel) <= sqr(maxError)) rays[m++] = r;
    }
    a = farthest(rays.data(), m, 0);
    b = farthest(rays.data(), m, a);
    const V da = bestX - rays[a].center, db = bestX - rays[b].center;
    if (cv::norm(da.cross(db)) < minAngle * cv::norm(da) * cv::norm(db)) return 0;
    track.xyz = bestX;
    return best;
}

inline void retriangulate(Map& map, bool finalPass) {
    for (auto& track : map.tracks) track.support = triangulate(map, track, finalPass);
}

}  // namespace keepspace::sfm
