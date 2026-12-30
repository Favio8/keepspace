#pragma once

#include "sfm_tracking.h"

namespace keepspace::sfm {

struct Pair {
    int a = -1, b = -1;
    double score = 0.;
    std::vector<Pixel> left, right;
    std::vector<uchar> offPlane;
    M fundamental = M::zeros();
};

// Shortlist from different parts of the sequence and several temporal scales.
// The first two frames of a phone video often have almost no baseline.
inline std::vector<Pair> shortlist(const Map& map) {
    const int n = int(map.views.size());
    struct Stat { int count = 0; double motion = 0.; };
    std::vector<Stat> stats(n * n);
    for (const auto& track : map.tracks) {
        for (auto i = track.obs.begin(); i != track.obs.end(); ++i) {
            for (auto j = i + 1; j != track.obs.end(); ++j) {
                auto& s = stats[i->view * n + j->view];
                Pixel d = j->pixel - i->pixel;
                s.motion += std::min(0.14 * map.k.edge(), std::sqrt(double(d.dot(d))));
                ++s.count;
            }
        }
    }
    std::array<Pair, 20> bins;
    for (int a = 0; a < n; ++a) {
        for (int b = a + 1; b < n; ++b) {
            const auto& s = stats[a * n + b];
            if (s.count < 72 || s.motion < 3.5 * s.count) continue;
            int gap = b - a;
            int level = gap <= 2 ? 0 : gap <= 5 ? 1 : gap <= 10 ? 2 : gap <= 18 ? 3 : 4;
            auto& best = bins[level * 4 + 2 * (a + b) / n];
            double score = std::sqrt(s.count) * std::min(0.085 * map.k.edge(), s.motion / s.count);
            if (score > best.score) {
                best.a = a;
                best.b = b;
                best.score = score;
            }
        }
    }
    std::vector<Pair> choices;
    for (auto& pair : bins) {
        if (pair.a < 0) continue;
        for (const auto& ft : map.views[pair.a].features) {
            const auto& obs = map.tracks[ft.track].obs;
            // Observations are contiguous in the retained view sequence.
            int idx = pair.b - obs.front().view;
            if (idx < int(obs.size()) && obs[idx].view == pair.b) {
                pair.left.push_back(ft.pixel);
                pair.right.push_back(obs[idx].pixel);
            }
        }
        choices.push_back(std::move(pair));
    }
    return choices;
}

inline bool checkGeometry(Pair& pair, const Calibration& k) {
    if (pair.left.size() < 72) return false;
    cv::Mat mask;
    const auto f = cv::findFundamentalMat(pair.left, pair.right, cv::USAC_MAGSAC,
                                          1.45, 0.999, 600, mask);
    if (f.rows != 3 || f.cols != 3 || !cv::checkRange(f)) return false;
    pair.fundamental = M(f);
    const int total = int(pair.left.size());
    int n = 0;
    for (int j = 0; j < total; ++j) {
        if (!mask.at<uchar>(j)) continue;
        pair.left[n] = pair.left[j];
        pair.right[n++] = pair.right[j];
    }
    if (n < 64 || n < total * 0.52) return false;
    pair.left.resize(n);
    pair.right.resize(n);
    // A rotation about a fixed center and a single flat wall are both
    // explained by one homography, even with a badly guessed focal length.
    const auto h = cv::findHomography(pair.left, pair.right, cv::USAC_MAGSAC, 2., mask, 500, 0.998);
    if (h.empty() || !cv::checkRange(h)) return false;
    std::vector<Pixel> planar;
    cv::perspectiveTransform(pair.left, planar, h);
    pair.offPlane.resize(n);
    int off = 0;
    Coverage all, depth;
    for (int j = 0; j < n; ++j) {
        Pixel d = planar[j] - pair.right[j];
        all.add(pair.left[j], k);
        if (d.dot(d) > sqr(std::max(2.8, k.edge() * 0.005))) {
            pair.offPlane[j] = 1;
            depth.add(pair.left[j], k);
            ++off;
        }
    }
    if (!all.enough() || off < std::max(22., n * 0.095) || depth.count() < 3) return false;
    pair.score = std::sqrt(double(n)) * (double(n) / total) *
                 std::min(1., double(off) / n * 3.5) * (0.7 + 0.3 * std::min(1., (pair.b - pair.a) / 8.));
    return true;
}

// Equal nonzero singular values are necessary for K^T F K to be essential.
// Use several baselines and a weak phone-lens prior. Pure translation cannot
// determine focal length, so do not treat a flat minimum as a calibration.
inline double estimateFocal(Calibration k, const std::vector<Pair>& pairs) {
    double initial = k.f, best = initial, minCost = std::numeric_limits<double>::infinity();
    for (int j = -19; j <= 25; ++j) {
        k.f = initial * std::exp(0.026 * j);
        M matrix = k.matrix();
        double cost = 0., total = 0.;
        for (const auto& pair : pairs) {
            M e = matrix.t() * pair.fundamental * matrix;
            V s;
            cv::SVD::compute(e, s);
            double gap = (s[0] - s[1]) / std::max(s[0], 1e-12);
            cost += pair.score * std::min(0.065, gap);
            total += pair.score;
        }
        cost = cost / total + 0.025 * sqr(std::log(k.f / initial));
        if (cost < minCost) {
            minCost = cost;
            best = k.f;
        }
    }
    return best;
}

inline double evaluatePose(const Calibration& k, const Pair& pair, const cv::Mat& e,
                           cv::Mat mask, Pose& out) {
    if (e.rows != 3 || e.cols != 3 || !cv::checkRange(e)) return 0.;
    cv::Mat r, t;
    int n = cv::recoverPose(e, pair.left, pair.right, k.matrix(), r, t, 100., mask);
    if (n < 56 || n < int(pair.left.size() * 0.56)) return 0.;
    const Pose pose{M(r), V(t), true};
    Coverage coverage;
    std::vector<float> parallax;
    int off = 0;
    const Pose anchor{};
    for (int j = 0; j < int(pair.left.size()); ++j) {
        if (!mask.at<uchar>(j)) continue;
        V x;
        double sine = intersection(ray(k, anchor, {0, pair.left[j]}),
                                   ray(k, pose, {1, pair.right[j]}), x);
        if (sine < 0.95 * kRad || error2(k, anchor, x, pair.left[j]) > sqr(1.7) ||
            error2(k, pose, x, pair.right[j]) > sqr(1.7)) continue;
        parallax.push_back(float(sine));
        coverage.add(pair.left[j], k);
        off += pair.offPlane[j];
    }
    const int kept = int(parallax.size());
    if (kept < 56 || kept < int(pair.left.size() * 0.5) || off < 18 || !coverage.enough()) return 0.;
    const double median = quantile(parallax, 0.5);
    if (median < 1.55 * kRad || quantile(parallax, 0.75) < 1.85 * kRad) return 0.;
    out = pose;
    double precision = double(kept) / pair.left.size();
    return pair.score * sqr(precision) * std::min(1., median / (6. * kRad)) *
           std::min(1., 4. * off / kept);
}

inline void initialize(Map& map, const Progress& progress) {
    auto candidates = shortlist(map);
    if (candidates.empty())
        throw std::runtime_error("相邻画面缺少稳定的共同特征。请缓慢侧移，保持画面清晰且有足够重叠。");
    std::vector<Pair> pairs;
    for (int i = 0; i < int(candidates.size()); ++i) {
        report(progress, 0.32 + 0.055 * i / candidates.size());
        if (checkGeometry(candidates[i], map.k)) pairs.push_back(std::move(candidates[i]));
    }
    if (pairs.empty())
        throw std::runtime_error("缺少可辨认的前后景视差。请侧移或绕物体拍摄，避免原地转动或只拍一面墙。");
    map.k.f = estimateFocal(map.k, pairs);
    std::sort(pairs.begin(), pairs.end(), [](const Pair& a, const Pair& b) { return a.score > b.score; });
    const M k = map.k.matrix();
    double best = 0.;
    Pose second;
    int limit = std::min(12, int(pairs.size()));
    for (int i = 0; i < limit; ++i) {
        report(progress, 0.375 + 0.065 * i / limit);
        const auto& pair = pairs[i];
        if (best >= pair.score) break;
        auto tryPose = [&](const cv::Mat& e, cv::Mat mask) {
            Pose pose;
            double score = evaluatePose(map.k, pair, e, std::move(mask), pose);
            if (score > best) {
                best = score;
                map.origin = pair.a;
                map.scaleView = pair.b;
                second = pose;
            }
        };
        tryPose(cv::Mat(k.t() * pair.fundamental * k), {});
        cv::Mat mask;
        cv::Mat essential = cv::findEssentialMat(pair.left, pair.right, k, cv::USAC_MAGSAC,
                                                  0.999, 1.45, 500, mask);
        tryPose(essential, mask);
    }
    if (map.origin < 0)
        throw std::runtime_error("有效视差不足，无法可靠估计深度。请增加侧向移动距离，并让前景和背景同时入镜。");
    map.poses[map.origin].known = true;
    map.poses[map.scaleView] = second;
    map.registered = 2;
    retriangulate(map, false);
}

}  // namespace keepspace::sfm
