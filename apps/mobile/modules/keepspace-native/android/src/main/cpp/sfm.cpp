#include "reconstruction.h"
#include "sfm_bundle.h"
#include "sfm_densify.h"
#include "sfm_initializer.h"

namespace keepspace {
namespace sfm {
namespace {

void validateFrames(const std::vector<Frame>& frames) {
    if (frames.size() < kMinViews)
        throw std::runtime_error("可用帧不到 8 张。请连续拍摄更长一段有侧向移动的视频。");
    if (frames.size() > kMaxViews)
        throw std::runtime_error("本次抽帧过多，请控制在 64 帧以内。");
    const int w = frames.front().width, h = frames.front().height;
    if (w < 96 || h < 96 || w > 1280 || h > 1280 || w * h * frames.size() > 48000000)
        throw std::runtime_error("帧尺寸超出手机重建范围。请保持长边约 640 像素。");
    for (const auto& frame : frames) {
        if (frame.width != w || frame.height != h || frame.rgb.size() != 3u * w * h)
            throw std::runtime_error("视频帧尺寸不一致或 RGB 数据不完整，请重新选择视频。");
    }
}

int nextView(const Map& map, const std::vector<int>& attempted) {
    int best = -1;
    double score = 0.;
    for (int i = 0; i < int(map.views.size()); ++i) {
        if (map.poses[i].known || attempted[i] == map.registered) continue;
        int visible = 0, reliable = 0;
        Coverage coverage;
        for (const auto& ft : map.views[i].features) {
            int n = map.tracks[ft.track].support;
            if (n < 2) continue;
            ++visible;
            if (n >= 4) ++reliable;
            coverage.add(ft.pixel, map.k);
        }
        if (visible < kMinPose || !coverage.enough()) continue;
        double quality = (visible + 0.3 * reliable) * std::sqrt(double(coverage.count()));
        if (quality > score) {
            best = i;
            score = quality;
        }
    }
    return best;
}

bool registerView(Map& map, int id) {
    const auto& k = map.k;
    std::vector<cv::Point3d> points;
    std::vector<Pixel> pixels;
    for (auto ft : map.views[id].features) {
        const auto& track = map.tracks[ft.track];
        if (!track.support) continue;
        points.emplace_back(track.xyz);
        pixels.push_back(ft.pixel);
    }
    if (points.size() < kMinPose) return false;
    cv::Mat rvec, tvec, inliers;
    if (!cv::solvePnPRansac(points, pixels, k.matrix(), cv::noArray(), rvec, tvec, false,
                            160, 3.f, 0.999, inliers, cv::SOLVEPNP_EPNP) ||
        inliers.rows < kMinPose || inliers.rows < int(points.size() * 0.36)) return false;
    std::vector<cv::Point3d> good3d;
    std::vector<Pixel> good2d;
    for (int i = 0; i < inliers.rows; ++i) {
        int index = inliers.at<int>(i);
        good3d.push_back(points[index]);
        good2d.push_back(pixels[index]);
    }
    Pose p;
    for (int pass = 0; pass < 2; ++pass) {
        cv::solvePnPRefineLM(good3d, good2d, k.matrix(), cv::noArray(), rvec, tvec);
        cv::Rodrigues(rvec, p.r);
        p.t = V(tvec);
        Coverage coverage;
        good3d.clear();
        good2d.clear();
        for (int i = 0; i < int(points.size()); ++i) {
            if (error2(k, p, V(points[i]), pixels[i]) <= sqr(kInlier)) {
                coverage.add(pixels[i], k);
                good3d.push_back(points[i]);
                good2d.push_back(pixels[i]);
            }
        }
        if (good3d.size() < kMinPose || good3d.size() < 0.36 * points.size() || !coverage.enough())
            return false;
    }
    p.known = true;
    map.poses[id] = p;
    ++map.registered;
    for (const auto& ft : map.views[id].features) {
        auto& track = map.tracks[ft.track];
        if (!track.support) track.support = triangulate(map, track, false);
        else if (error2(k, p, track.xyz, ft.pixel) < sqr(kInlier)) ++track.support;
    }
    return true;
}

void registerCameras(Map& map, int required, const Progress& progress) {
    auto checkpoint = [&](int) {
        report(progress, 0.44 + 0.27 * (map.registered - 2) / (map.views.size() - 2));
    };
    Bundle(map).optimize(7, checkpoint);
    retriangulate(map, false);
    std::vector<int> attempted(map.views.size(), -1);
    while (true) {
        checkpoint(0);
        int next = nextView(map, attempted);
        if (next < 0) break;
        attempted[next] = map.registered;
        if (!registerView(map, next)) continue;
        const int n = map.registered;
        if (n == 4 || n == 8 || n % 12 == 0) {
            Bundle(map).optimize(5, checkpoint);
            retriangulate(map, false);
        }
    }
    if (map.registered < required) {
        throw std::runtime_error("仅定位到 " + std::to_string(map.registered) +
            " 帧，至少需要 " + std::to_string(required) +
            " 帧。请勿切换镜头或缩放，放慢移动速度并保持画面重叠。");
    }
    Bundle(map).optimize(12, [&](int i) { report(progress, 0.72 + 0.05 * i / 12.); });
    retriangulate(map, true);
    // A substantially different lens can make long tracks fail the first
    // inlier test. Rebuild the observation set with the updated intrinsics.
    double oldFocal = map.k.f;
    Bundle(map).optimize(18, [&](int i) { report(progress, 0.77 + 0.045 * i / 18.); });
    retriangulate(map, true);
    if (std::abs(std::log(map.k.f / oldFocal)) > 0.04) {
        Bundle(map).optimize(18, [&](int i) { report(progress, 0.815 + 0.025 * i / 18.); });
        retriangulate(map, true);
    }
}

// Export only cameras still supported by the final, multi-view point cloud.
// A PnP success based on a transient group of two-view tracks is insufficient.
void verifyCameras(Map& map, int required) {
    const Pose* prev = nullptr;
    int removed = 0;
    for (int i = 0; i < int(map.poses.size()); ++i) {
        auto& pose = map.poses[i];
        if (!pose.known) continue;
        Coverage coverage;
        std::vector<double> depths;
        for (const auto& ft : map.views[i].features) {
            const auto& track = map.tracks[ft.track];
            if (track.support >= 3 && error2(map.k, pose, track.xyz, ft.pixel) <= sqr(1.9)) {
                coverage.add(ft.pixel, map.k);
                depths.push_back(pose.apply(track.xyz)[2]);
            }
        }
        if (depths.size() < kMinPose || !coverage.enough()) {
            pose.known = false;
            ++removed;
            continue;
        }
        if (prev) {
            M change = pose.r * prev->r.t();
            double motion = cv::norm(prev->center() - pose.center()) / quantile(depths, 0.5);
            if (cv::trace(change) < 1. + 2. * std::cos(50. * kRad) || !(motion < 0.65))
                throw std::runtime_error("相机轨迹出现大幅跳变。请稳定移动手机，保持场景静止，避免剪辑或快速转身。");
        }
        prev = &pose;
    }
    map.registered -= removed;
    if (map.registered < required)
        throw std::runtime_error("可靠定位的画面比例不足。请保留连续、有纹理且前后重叠的拍摄片段。");
    if (removed) retriangulate(map, true);
}

Camera camera(const Map& map, int i) {
    const auto& pose = map.poses[i];
    Camera result;
    result.frameIndex = map.views[i].source;
    result.fx = result.fy = map.k.f;
    result.cx = map.k.cx();
    result.cy = map.k.cy();
    std::copy_n(pose.r.val, 9, result.rotation.begin());
    std::copy_n(pose.t.val, 3, result.translation.begin());
    return result;
}

cv::Vec3f sample(const Frame& frame, Pixel u) {
    const int x = int(u.x), y = int(u.y);
    const float a = u.x - x, b = u.y - y;
    const auto* row = frame.rgb.data() + (y * frame.width + x) * 3;
    const auto* below = row + frame.width * 3;
    cv::Vec3f color;
    for (int c = 0; c < 3; ++c) {
        color[c] = (1 - b) * ((1 - a) * row[c] + a * row[c + 3]) +
                   b * ((1 - a) * below[c] + a * below[c + 3]);
    }
    return color;
}

Scene exportScene(const Map& map, const std::vector<Frame>& frames) {
    Scene scene;
    for (int i = 0; i < int(map.poses.size()); ++i)
        if (map.poses[i].known) scene.cameras.push_back(camera(map, i));
    double accumulated = 0.;
    int observations = 0;
    for (const auto& track : map.tracks) {
        if (track.support < 3) continue;
        Point point;
        std::array<float, kMaxViews> colors[3];
        double sum = 0.;
        for (const auto& o : track.obs) {
            const auto& pose = map.poses[o.view];
            if (!pose.known) continue;
            double e2 = error2(map.k, pose, track.xyz, o.pixel);
            if (!(e2 <= sqr(1.9))) continue;
            const auto rgb = sample(frames[map.views[o.view].source], o.pixel);
            for (int c = 0; c < 3; ++c) colors[c][point.observations] = rgb[c];
            ++point.observations;
            sum += e2;
        }
        if (point.observations < 3 || sum > sqr(1.3) * point.observations) continue;
        for (int c = 0; c < 3; ++c) {
            auto& ch = colors[c];
            auto mid = ch.begin() + point.observations / 2;
            std::nth_element(ch.begin(), mid, ch.begin() + point.observations);
            point.rgb[c] = cv::saturate_cast<uchar>(*mid);
            point.xyz[c] = float(track.xyz[c]);
        }
        point.errorPx = float(std::sqrt(sum / point.observations));
        scene.points.push_back(point);
        accumulated += sum;
        observations += point.observations;
    }
    if (scene.points.size() < 120)
        throw std::runtime_error("可靠三维点太少。请绕有纹理的主体拍摄，并让前景和背景都保持清晰。");
    scene.reprojectionPx = std::sqrt(accumulated / observations);
    if (!(scene.reprojectionPx < 1.1))
        throw std::runtime_error("多视角重投影误差过大。请勿变焦，保持场景静止并放慢拍摄速度。");
    return scene;
}

}  // namespace
}  // namespace sfm

Scene reconstruct(const std::vector<Frame>& frames, const Progress& progress) {
    using namespace sfm;
    report(progress, 0.);
    validateFrames(frames);
    int required = std::max(kMinViews, (int(frames.size()) * 3 + 4) / 5);
    Map map(frames.front());
    trackFrames(map, frames, required, progress);
    initialize(map, progress);
    registerCameras(map, required, progress);
    report(progress, 0.84);
    verifyCameras(map, required);
    densify(map, progress);
    report(progress, 0.99);
    Scene scene = exportScene(map, frames);
    report(progress, 1.);
    return scene;
}

}  // namespace keepspace
