#pragma once

#include "sfm_tracking.h"

namespace keepspace::sfm {

// Densification is deliberately separate from the pose solve. A nearby
// landmark provides only the initial search position in a partner image.
// Triangulate the measured pixels anew; never export an interpolated depth.
namespace dense {

struct Candidate {
    Pixel source;
    V prediction;
    std::array<Observation, 4> matches;
    int count = 0;
};

struct Anchor {
    Pixel pixel;
    double depth;
};

inline std::vector<Candidate> candidates(const Map& map, int ref, double& typical) {
    const auto& view = map.views[ref];
    const auto& pose = map.poses[ref];
    const auto& k = map.k;
    const int pitch = std::clamp(k.edge() / 48, 8, 18);
    const int cols = (k.width + pitch - 1) / pitch, rows = (k.height + pitch - 1) / pitch;
    std::vector<std::vector<Anchor>> grid(cols * rows);
    std::vector<double> depths;
    for (const auto& ft : view.features) {
        const auto& track = map.tracks[ft.track];
        if (track.support < 3 || error2(k, pose, track.xyz, ft.pixel) > sqr(1.4)) continue;
        double z = pose.apply(track.xyz)[2];
        const int cell = int(ft.pixel.y) / pitch * cols + int(ft.pixel.x) / pitch;
        grid[cell].push_back({ft.pixel, z});
        depths.push_back(z);
    }
    if (depths.size() < 48) return {};
    typical = quantile(depths, 0.5);

    cv::Mat mask(k.height, k.width, CV_8U, cv::Scalar(255));
    cv::rectangle(mask, cv::Rect(0, 0, k.width, k.height), cv::Scalar(0), 13);
    for (const auto& track : map.tracks) {
        if (track.support < 3) continue;
        const V q = pose.apply(track.xyz);
        if (q[2] <= 0.) continue;
        const Pixel u = k.project(q);
        if (inside(mask, u, 1)) cv::circle(mask, u, 3, cv::Scalar(0), -1);
    }
    std::vector<Pixel> corners;
    cv::goodFeaturesToTrack(view.gray, corners, std::min(6000, k.width * k.height / 42),
                            0.004, 3.6, mask, 3);
    std::vector<Candidate> output;
    output.reserve(corners.size());
    for (auto u : corners) {
        const int x = int(u.x) / pitch, y = int(u.y) / pitch;
        double best = sqr(1.5 * pitch), z = 0.;
        for (int b = std::max(0, y - 1); b <= std::min(rows - 1, y + 1); ++b) {
            for (int a = std::max(0, x - 1); a <= std::min(cols - 1, x + 1); ++a) {
                for (const auto& hit : grid[b * cols + a]) {
                    Pixel diff = hit.pixel - u;
                    double d2 = diff.dot(diff);
                    if (d2 < best) {
                        best = d2;
                        z = hit.depth;
                    }
                }
            }
        }
        if (z > 0.) output.push_back({u, pose.center() + pose.r.t() * k.unproject(u) * z, {}, 0});
    }
    return output;
}

inline std::vector<int> partners(const Map& map, int ref, double depth) {
    const auto& p = map.poses[ref];
    std::vector<std::pair<double, int>> scores;
    for (int j = 0; j < int(map.poses.size()); ++j) {
        const auto& other = map.poses[j];
        if (!other.known || j == ref) continue;
        double separation = cv::norm(other.center() - p.center()) / depth;
        if (separation < 0.025 || separation > 0.34) continue;
        double rotation = 3. - cv::trace(other.r * p.r.t());
        scores.emplace_back(std::abs(separation - 0.092) + 0.45 * rotation, j);
    }
    std::sort(scores.begin(), scores.end());
    std::vector<int> result;
    for (const auto& item : scores) {
        int id = item.second;
        bool redundant = false;
        for (int prev : result) {
            if (cv::norm(map.poses[id].center() - map.poses[prev].center()) < 0.022 * depth)
                redundant = true;
        }
        if (redundant) continue;
        result.push_back(id);
        if (result.size() == 4) break;
    }
    return result;
}

inline void match(const Map& map, int ref, int other, std::vector<Candidate>& trials) {
    const auto& a = map.views[ref].gray;
    const auto& b = map.views[other].gray;
    const auto& pose = map.poses[other];
    std::vector<Pixel> start, next, reverse;
    std::vector<int> ids;
    for (int i = 0; i < int(trials.size()); ++i) {
        V q = pose.apply(trials[i].prediction);
        if (q[2] <= 0.) continue;
        Pixel u = map.k.project(q);
        if (!inside(b, u, 6)) continue;
        ids.push_back(i);
        start.push_back(trials[i].source);
        next.push_back(u);
    }
    if (ids.empty()) return;
    std::vector<uchar> ok, back;
    std::vector<float> err, backErr;
    const auto criteria = cv::TermCriteria(cv::TermCriteria::COUNT | cv::TermCriteria::EPS, 12, 0.02);
    cv::calcOpticalFlowPyrLK(a, b, start, next, ok, err, {11, 11}, 1, criteria,
                             cv::OPTFLOW_USE_INITIAL_FLOW);
    int kept = 0;
    for (int i = 0; i < int(ids.size()); ++i) {
        if (!ok[i] || err[i] > 16.f || !inside(b, next[i], 6)) continue;
        reverse.push_back(start[i]);
        ids[kept] = ids[i];
        next[kept++] = next[i];
    }
    if (!kept) return;
    next.resize(kept);
    cv::calcOpticalFlowPyrLK(b, a, next, reverse, back, backErr, {11, 11}, 0, criteria,
                             cv::OPTFLOW_USE_INITIAL_FLOW);
    for (int i = 0; i < kept; ++i) {
        Candidate& candidate = trials[ids[i]];
        Pixel diff = reverse[i] - candidate.source;
        if (back[i] && backErr[i] < 16.f && diff.dot(diff) < 0.24f)
            candidate.matches[candidate.count++] = {other, next[i]};
    }
}

inline bool confirm(const Map& map, int ref, const Candidate& c, Track& track) {
    if (c.count < 2) return false;
    track.obs.clear();
    track.obs.push_back({ref, c.source});
    for (int j = 0; j < c.count; ++j) track.obs.push_back(c.matches[j]);
    track.support = 0;
    if (triangulate(map, track, true) < 3) return false;
    const auto& pose = map.poses[ref];
    if (error2(map.k, pose, track.xyz, c.source) > sqr(0.65)) return false;
    const V v = track.xyz - pose.center();
    double maxSine = 0.;
    int n = 1;
    for (int j = 0; j < c.count; ++j) {
        auto o = c.matches[j];
        const auto& other = map.poses[o.view];
        if (error2(map.k, other, track.xyz, o.pixel) > sqr(0.85)) continue;
        V d = track.xyz - other.center();
        maxSine = std::max(maxSine, cv::norm(d.cross(v)) / (cv::norm(d) * cv::norm(v)));
        track.obs[n++] = o;
    }
    if (n < 3 || maxSine < 2. * kRad) return false;
    track.obs.resize(n);
    track.support = n;
    return true;
}

}  // namespace dense

inline void densify(Map& map, const Progress& progress) {
    std::vector<int> ids;
    for (int i = 0; i < int(map.poses.size()); ++i) if (map.poses[i].known) ids.push_back(i);
    const int count = std::min(5, int(ids.size() / 3));
    int remaining = std::min(16000, map.k.width * map.k.height / 17);
    for (int i = 0; i < count && remaining > 0; ++i) {
        report(progress, 0.85 + 0.14 * i / count);
        int slot = (i + count / 2) % count;
        int ref = ids[(2 * slot + 1) * ids.size() / (2 * count)];
        double depth = 0.;
        auto trials = dense::candidates(map, ref, depth);
        if (trials.empty()) continue;
        auto companions = dense::partners(map, ref, depth);
        if (companions.size() < 2) continue;
        for (int j = 0; j < int(companions.size()); ++j) {
            report(progress, 0.85 + 0.14 * (i + double(j + 1) / 5.) / count);
            dense::match(map, ref, companions[j], trials);
        }
        Track measured;
        for (const auto& c : trials) {
            if (!dense::confirm(map, ref, c, measured)) continue;
            map.tracks.push_back(std::move(measured));
            if (--remaining == 0) break;
        }
    }
}

}  // namespace keepspace::sfm
