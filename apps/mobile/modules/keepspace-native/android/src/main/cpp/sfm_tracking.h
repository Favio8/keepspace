#pragma once

#include "sfm_geometry.h"

#include <opencv2/features2d.hpp>
#include <opencv2/video/tracking.hpp>

namespace keepspace::sfm {

inline void report(const Progress& progress, double value) {
    if (progress) progress(value);
}

inline bool inside(const cv::Mat& image, Pixel x, int margin) {
    return x.x >= margin && x.y >= margin && x.x < image.cols - margin && x.y < image.rows - margin;
}

// The descriptor pass is only a motion initializer for unusually large jumps.
// Every candidate still has to pass bidirectional optical flow and SfM.
inline bool predictJump(const cv::Mat& a, const cv::Mat& b, const std::vector<Pixel>& src,
                        std::vector<Pixel>& guess) {
    auto orb = cv::ORB::create(900, 1.2f, 6, 16, 0, 2, cv::ORB::HARRIS_SCORE, 31, 12);
    std::vector<cv::KeyPoint> ka, kb;
    cv::Mat da, db;
    orb->detectAndCompute(a, cv::noArray(), ka, da);
    orb->detectAndCompute(b, cv::noArray(), kb, db);
    if (da.rows < 20 || db.rows < 20) return false;
    std::vector<std::vector<cv::DMatch>> matches;
    cv::BFMatcher(cv::NORM_HAMMING).knnMatch(da, db, matches, 2);
    std::vector<Pixel> x, y;
    for (auto& pair : matches) {
        if (pair.size() == 2 && pair[0].distance < 0.78f * pair[1].distance) {
            x.push_back(ka[pair[0].queryIdx].pt);
            y.push_back(kb[pair[0].trainIdx].pt);
        }
    }
    if (x.size() < 15) return false;
    cv::Mat mask;
    auto affine = cv::estimateAffinePartial2D(x, y, mask, cv::RANSAC, 5., 300, 0.99);
    if (affine.empty() || cv::countNonZero(mask) < 12) return false;
    cv::transform(src, guess, affine);
    return true;
}

constexpr int kWindow = 17;
constexpr int kLevels = 3;

inline std::vector<Feature> follow(const View& prev, const std::vector<cv::Mat>& from,
                                   const std::vector<cv::Mat>& to, const cv::Mat& gray) {
    std::vector<Pixel> src, next, back;
    src.reserve(prev.features.size());
    for (auto& ft : prev.features) src.push_back(ft.pixel);
    if (src.empty()) return {};
    std::vector<Feature> best;
    const auto term = cv::TermCriteria(cv::TermCriteria::COUNT | cv::TermCriteria::EPS, 18, 0.025);
    cv::Size window(kWindow, kWindow);
    for (int attempt = 0; attempt < 2; ++attempt) {
        if (attempt && !predictJump(prev.gray, gray, src, next)) break;
        std::vector<uchar> ok, reverse;
        std::vector<float> error, reverseError;
        cv::calcOpticalFlowPyrLK(from, to, src, next, ok, error, window, kLevels, term,
                                 attempt ? cv::OPTFLOW_USE_INITIAL_FLOW : 0);
        std::vector<int> ids;
        std::vector<Pixel> passed;
        back.clear();
        for (int j = 0; j < int(src.size()); ++j) {
            if (ok[j] && error[j] < 28.f && inside(gray, next[j], 5)) {
                ids.push_back(j);
                passed.push_back(next[j]);
                back.push_back(src[j]);
            }
        }
        if (passed.size() < kMinPose) continue;
        cv::calcOpticalFlowPyrLK(to, from, passed, back, reverse, reverseError, window, 1, term,
                                 cv::OPTFLOW_USE_INITIAL_FLOW);
        std::vector<Feature> good;
        for (int i = 0; i < int(ids.size()); ++i) {
            int j = ids[i];
            Pixel diff = back[i] - src[j];
            if (reverse[i] && diff.dot(diff) <= 0.95f * 0.95f && reverseError[i] < 28.f)
                good.push_back({prev.features[j].track, passed[i]});
        }
        if (good.size() > best.size()) best.swap(good);
        if (best.size() >= 0.36 * src.size()) break;
    }
    return best;
}

inline void replenish(Map& map, View& view) {
    const auto& k = map.k;
    const int target = std::clamp(k.width * k.height / 140, 350, 2200);
    const int spacing = std::clamp(int(std::round(k.edge() / 85.)), 4, 9);
    if (int(view.features.size()) > 0.90 * target) return;
    cv::Mat mask(k.height, k.width, CV_8U, cv::Scalar(255));
    cv::rectangle(mask, cv::Rect(0, 0, k.width, k.height), cv::Scalar(0), 11);
    for (const auto& ft : view.features) cv::circle(mask, ft.pixel, spacing, cv::Scalar(0), -1);
    std::vector<Pixel> corners;
    cv::goodFeaturesToTrack(view.gray, corners, target - int(view.features.size()), 0.007, spacing,
                            mask, 5, false, 0.04);
    for (auto p : corners) {
        int track = int(map.tracks.size());
        view.features.push_back({track, p});
        map.tracks.emplace_back();
    }
}

inline void trackFrames(Map& map, const std::vector<Frame>& frames, int required,
                        const Progress& progress) {
    std::vector<cv::Mat> thumbnails, previous, current;
    const auto& k = map.k;
    const int n = int(frames.size());
    int textured = 0, unique = 0, dropped = 0;
    for (int i = 0; i < n; ++i) {
        report(progress, 0.01 + 0.31 * i / n);
        const auto& frame = frames[i];
        const cv::Mat rgb(k.height, k.width, CV_8UC3, const_cast<std::uint8_t*>(frame.rgb.data()));
        View view;
        view.source = i;
        cv::cvtColor(rgb, view.gray, cv::COLOR_RGB2GRAY);
        cv::Scalar mean, sigma;
        cv::meanStdDev(view.gray, mean, sigma);
        if (sigma[0] < 5.) continue;
        ++textured;
        cv::Mat thumb;
        cv::resize(view.gray, thumb, {80, 60}, 0., 0., cv::INTER_AREA);
        bool duplicate = false;
        for (const auto& prev : thumbnails) {
            if (cv::norm(thumb, prev, cv::NORM_L1) < 1.65 * thumb.total()) {
                duplicate = true;
                break;
            }
        }
        if (duplicate) continue;
        thumbnails.push_back(thumb);
        ++unique;
        cv::buildOpticalFlowPyramid(view.gray, current, {kWindow, kWindow}, kLevels);
        if (!map.views.empty()) {
            view.features = follow(map.views.back(), previous, current, view.gray);
            // Give an isolated corrupt frame one chance to be bypassed. A real
            // cut starts an unconnected track set, never an interpolated pose.
            if (view.features.size() < kMinPose && dropped++ == 0) continue;
        }
        replenish(map, view);
        if (view.features.size() < 60) continue;
        dropped = 0;
        const int id = int(map.views.size());
        for (const auto& ft : view.features) map.tracks[ft.track].obs.push_back({id, ft.pixel});
        map.views.push_back(std::move(view));
        previous.swap(current);
    }
    if (textured < required)
        throw std::runtime_error("画面纹理或亮度不足。请补光并拍入有细节的物体，避免大面积白墙。");
    if (unique < required)
        throw std::runtime_error("有效画面重复过多。请侧向移动手机，连续拍摄不同视角。");
    if (int(map.views.size()) < required)
        throw std::runtime_error("可跟踪的清晰帧太少。请放慢移动速度，保持主体清晰且相邻画面重叠。");
    map.poses.resize(map.views.size());
}

}  // namespace keepspace::sfm
