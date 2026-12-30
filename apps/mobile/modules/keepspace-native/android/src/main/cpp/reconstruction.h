#pragma once

#include <array>
#include <cstdint>
#include <functional>
#include <string>
#include <vector>

namespace keepspace {

// Packed, upright RGB. Camera convention matches OpenCV: +X right, +Y down,
// +Z forward, world-to-camera transforms. Timestamps refer to the source take.
struct Frame {
    int width = 0, height = 0;
    std::int64_t timeUs = 0;
    std::vector<std::uint8_t> rgb;
};

struct Camera {
    int frameIndex = 0;
    double fx = 0, fy = 0, cx = 0, cy = 0;
    std::array<double, 9> rotation{1,0,0, 0,1,0, 0,0,1};  // row-major
    std::array<double, 3> translation{};
};

struct Point {
    std::array<float, 3> xyz{};
    std::array<std::uint8_t, 3> rgb{};
    int observations = 0;
    float errorPx = 0;
};

struct Scene {
    std::vector<Camera> cameras;
    std::vector<Point> points;
    double reprojectionPx = 0;
};

struct Result {
    // 32-byte .splat rows as consumed by packages/viewer. Positions, scales,
    // and the initial camera below share the same normalized world frame.
    std::vector<std::uint8_t> splats;
    std::array<double,3> position{}, target{}, up{};
    double fov = 0;        // vertical degrees
    double psnr = 0;       // validation only, 0 if unavailable
    int steps = 0;
};

// Stage-local fraction [0, 1]. Callback may throw to cancel; never swallow it.
using Progress = std::function<void(double)>;

// Throws std::runtime_error on unusable evidence. No synthetic fallback scene.
Scene reconstruct(const std::vector<Frame>& frames, const Progress& progress);
Result train(const std::vector<Frame>& frames, const Scene& scene, int maxPoints,
             int steps, const Progress& progress);

}  // namespace keepspace
