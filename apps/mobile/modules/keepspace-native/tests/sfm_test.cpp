// Standalone, CPU only. From the module root, with an OpenCV 4 development kit:
// c++ -O3 -std=c++17 -Iandroid/src/main/cpp tests/sfm_test.cpp android/src/main/cpp/sfm.cpp $(pkg-config --cflags --libs opencv4) -o sfm_test
// ./sfm_test           (regression suite)    ./sfm_test --stress   (all cases)
// ./sfm_test arc       (one case)
#include "reconstruction.h"

#include <opencv2/calib3d.hpp>
#include <opencv2/imgproc.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
using keepspace::Camera;
using keepspace::Frame;
using keepspace::Scene;
using V = cv::Vec3d;
using M = cv::Matx33d;

void check(bool ok, const std::string& what) {
    if (!ok) throw std::runtime_error(what);
}

struct View {
    V center;
    M rotation;
};

enum class Motion { Orbit, Slide, Turn, Forward, Circle, Static };
struct Take {
    int n = 26, w = 480, h = 320;
    double f = 427;
    Motion motion = Motion::Orbit;
    bool flat = false;
    double travel = 1;
    bool occlusion = false;
};

View truth(const Take& t, int i) {
    double u = 2.0 * i / (t.n - 1) - 1;
    double a = 0.39 * t.travel * u;
    V center(0, 0, 0);
    M r = M::eye();
    if (t.motion == Motion::Slide) {
        center = t.travel * V(0.88 * u, 0.12 * std::sin(4 * u), 0);
    } else if (t.motion == Motion::Circle) {
        center = t.travel * V(0.72 * std::cos(CV_PI * u), 0.42 * std::sin(CV_PI * u), 0);
    } else if (t.motion == Motion::Forward) {
        center = t.travel * V(0.15 * std::sin(3 * u), 0.05 * u, 0.76 * u);
        cv::Rodrigues(V(0.03 * u, 0.1 * u, 0.017 * std::cos(7 * u)), r);
    } else if (t.motion == Motion::Orbit || t.motion == Motion::Turn) {
        if (t.motion == Motion::Orbit)
            center = V(4.2 * std::sin(a), 0.2 * std::sin(3.7 * u), 4.2 * (1 - std::cos(a)));
        cv::Rodrigues(V(-0.044 * std::sin(3.7 * u), a, 0.026 * std::cos(6 * u)), r);
    }
    return {center, r};
}

// Independent ray caster. The solver only receives RGB pixels. Geometry spans
// a textured wall, three tilted panels and a curved foreground surface.
struct Panel {
    V p;
    double dx, dy, halfW, halfH;
};
const Panel panels[] = {
    {{0, 0, 7.5}, 0, 0, 100, 100},
    {{-1.45, -0.2, 4.9}, 0.26, -0.1, 0.91, 1.36},
    {{1.38, 0.35, 4.45}, -0.34, 0.09, 0.75, 1.22},
    {{0.5, -1.14, 5.1}, 0, 0.18, 1.07, 0.40},
};
const V ball(0.08, 0.19, 3.65);
constexpr double radius = 0.65;

double distanceToSurface(V x) {
    double d = std::abs(cv::norm(x - ball) - radius);
    for (auto& p : panels) {
        V q = x - p.p;
        d = std::min(d, cv::norm(V(std::max(0., std::abs(q[0]) - p.halfW),
                                   std::max(0., std::abs(q[1]) - p.halfH),
                                   q[2] - p.dx * q[0] - p.dy * q[1])));
    }
    return d;
}

cv::Mat pattern() {
    cv::Mat tex(1024, 1024, CV_8UC3, cv::Scalar(185, 120, 80));
    cv::RNG rng(12408);
    for (int i = 0; i < 13000; ++i) {
        cv::Rect b(rng.uniform(0, 1024), rng.uniform(0, 1024),
                   rng.uniform(3, 24), rng.uniform(3, 25));
        cv::rectangle(tex, b, cv::Scalar(rng.uniform(0, 256), rng.uniform(0, 256),
                                         rng.uniform(0, 256)), cv::FILLED);
    }
    cv::GaussianBlur(tex, tex, {5, 5}, 0.88);
    return tex;
}

std::vector<Frame> render(const Take& t) {
    const auto tex = pattern();
    std::vector<Frame> frames;
    cv::RNG noise(9326);
    for (int i = 0; i < t.n; ++i) {
        const auto cam = truth(t, i);
        const M inv = cam.rotation.t();
        Frame frame{t.w, t.h, i * 150000LL, {}};
        frame.rgb.resize(3 * t.w * t.h);
        cv::Mat img(t.h, t.w, CV_8UC3, frame.rgb.data());
        cv::Mat uv(t.h, t.w, CV_32FC2);
        for (int y = 0; y < t.h; ++y) {
            auto* coords = uv.ptr<cv::Vec2f>(y);
            for (int x = 0; x < t.w; ++x) {
                const V d = inv * V((x - (t.w - 1) / 2.) / t.f, (y - (t.h - 1) / 2.) / t.f, 1);
                double depth = 1e4;
                double s = 0, v = 0;
                int index = 0;
                for (auto& p : panels) {
                    V q = cam.center - p.p;
                    double z = (p.dx * q[0] + p.dy * q[1] - q[2]) /
                               (d[2] - p.dx * d[0] - p.dy * d[1]);
                    V a = q + d * z;
                    if (z > 0 && z < depth && std::abs(a[0]) < p.halfW && std::abs(a[1]) < p.halfH) {
                        depth = z;
                        s = a[0] * 97 + 317 * index;
                        v = a[1] * 97 + 121 * index;
                    }
                    if (t.flat) break;
                    ++index;
                }
                V q = cam.center - ball;
                double b = q.dot(d), det = b * b - d.dot(d) * (q.dot(q) - radius * radius);
                if (!t.flat && det > 0) {
                    double z = (-b - std::sqrt(det)) / d.dot(d);
                    if (z > 0 && z < depth) {
                        V hit = q + d * z;
                        s = 100 * std::atan2(hit[0], -hit[2]) + 115;
                        v = 100 * std::asin(std::clamp(hit[1] / radius, -1., 1.)) + 700;
                    }
                }
                coords[x] = cv::Vec2f(float(s), float(v));
            }
        }
        cv::remap(tex, img, uv, {}, cv::INTER_LINEAR, cv::BORDER_WRAP);
        cv::GaussianBlur(img, img, {3, 3}, 0.58);
        img.convertTo(img, -1, 1 + 0.025 * std::sin(double(i)), 0.5);
        cv::Mat grain(img.size(), img.type());
        noise.fill(grain, cv::RNG::NORMAL, cv::Scalar::all(12), cv::Scalar::all(1.8));
        cv::addWeighted(img, 1., grain, 1., -12., img);
        if (t.occlusion) {
            const int w = t.w / 5, h = t.h / 3;
            auto patch = img(cv::Rect((i * 19) % (t.w - w), t.h / 3, w, h));
            tex(cv::Rect(90, 22, w, h)).copyTo(patch);
            if (i == t.n / 2) img.setTo(cv::Scalar::all(50));
        }
        frames.push_back(std::move(frame));
    }
    return frames;
}

double percentile(std::vector<double> x, double q) {
    std::sort(x.begin(), x.end());
    return x.at(size_t((x.size() - 1) * q));
}

V centerOf(const Camera& c) {
    return -(M(c.rotation.data()).t() * V(c.translation.data()));
}

void validate(const Take& t, const Scene& scene) {
    check(scene.cameras.size() >= size_t(0.83 * t.n), "too few registered views");
    check(scene.points.size() >= 550, "too few points");
    const auto& ref = scene.cameras.at(scene.cameras.size() / 2);
    const auto key = truth(t, ref.frameIndex);
    const M world = key.rotation.t() * M(ref.rotation.data());
    const V origin = centerOf(ref);
    double a = 0, b = 0, far = 0;
    int prev = -1;
    std::vector<double> angles, centers, distances;
    for (auto& c : scene.cameras) {
        check(c.frameIndex > prev && c.frameIndex < t.n, "unordered camera indices");
        prev = c.frameIndex;
        check(c.fx == c.fy && c.fx == ref.fx && std::abs(c.cx - 0.5 * t.w) < 1 &&
              std::abs(c.cy - 0.5 * t.h) < 1, "inconsistent intrinsics");
        const auto gt = truth(t, c.frameIndex);
        V d = world * (centerOf(c) - origin);
        V e = gt.center - key.center;
        a += e.dot(d);
        b += d.dot(d);
        far = std::max(far, cv::norm(e));
        M r = M(c.rotation.data());
        check(cv::norm(r.t() * r - M::eye()) < 1e-6 && cv::determinant(r) > 0, "invalid rotation");
        angles.push_back(180. / CV_PI * std::acos(std::clamp((cv::trace(r * world.t() * gt.rotation.t()) - 1.) * 0.5, -1., 1.)));
    }
    check(a > 0 && b > 0 && far > 0, "reversed or stationary trajectory");
    const double scale = a / b;
    auto transform = [&](V x) { return key.center + scale * (world * (x - origin)); };
    for (auto& c : scene.cameras)
        centers.push_back(cv::norm(transform(centerOf(c)) - truth(t, c.frameIndex).center) / far);
    int red = 0, blue = 0;
    for (auto& p : scene.points) {
        check(p.observations >= 3 && p.observations <= int(scene.cameras.size()), "invalid track length");
        check(p.errorPx >= 0 && p.errorPx <= 2.5, "poor reprojection");
        V x = transform(V(p.xyz[0], p.xyz[1], p.xyz[2]));
        double d = distanceToSurface(x);
        check(std::isfinite(d), "invalid point");
        distances.push_back(d);
        red += p.rgb[0];
        blue += p.rgb[2];
    }
    double focal = std::abs(ref.fx / t.f - 1);
    std::cout << " views=" << scene.cameras.size() << "/" << t.n << " points=" << scene.points.size()
              << " error=" << scene.reprojectionPx << "px f=" << ref.fx << "/" << t.f
              << " center90=" << percentile(centers, 0.9) << " angle90=" << percentile(angles, 0.9)
              << "deg surface50=" << percentile(distances, 0.5)
              << " surface90=" << percentile(distances, 0.9) << std::endl;
    check(scene.reprojectionPx > 0 && scene.reprojectionPx < 1.5, "high mean reprojection error");
    check(red > 0 && blue > 0, "missing RGB samples");
    check(focal < 0.18, "bad focal length");
    check(percentile(angles, 0.9) < 3.0 && percentile(centers, 0.9) < 0.1, "bad camera trajectory");
    check(percentile(distances, 0.5) < 0.35 && percentile(distances, 0.9) < 0.8, "wrong surface geometry");
}

void solve(const Take& t) {
    const auto frames = render(t);
    double last = -1;
    int calls = 0;
    const auto begin = std::chrono::steady_clock::now();
    auto scene = keepspace::reconstruct(frames, [&](double f) {
        check(f >= last && f >= 0 && f <= 1, "non-monotone progress");
        last = f;
        ++calls;
    });
    double seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count();
    std::cout << " " << seconds << "s";
    check(last == 1. && calls >= t.n, "incomplete progress");
    validate(t, scene);
#ifdef KEEPSPACE_TEST_TRAIN
    // Test the actual hand-off, without the renderer receiving any ground-truth poses.
    last = 0;
    const auto result = keepspace::train(frames, scene, 6000, 64, [&](double f) {
        check(f >= last && f >= 0 && f <= 1, "non-monotone training progress");
        last = f;
    });
    check(last == 1 && result.steps > 0 && result.steps <= 64, "no completed checkpoint");
    check(!result.splats.empty() && result.splats.size() % 32 == 0 &&
          result.splats.size() <= 6000 * 32, "invalid exported model");
    check(result.psnr > 12. && result.fov >= 10. && result.fov <= 120., "validation quality regressed");
    std::cout << "  model " << result.splats.size() / 32 << " splats, validation " <<
        result.psnr << " dB" << std::endl;
#endif
}

void reject(const std::vector<Frame>& frames) {
    try {
        (void)keepspace::reconstruct(frames, {});
    } catch (const std::runtime_error& e) {
        check(std::string(e.what()).find_first_of("\xe5\xe6\xe7\xe8\xe9") != std::string::npos, "missing Chinese advice");
        std::cout << " rejected " << e.what() << std::endl;
        return;
    }
    throw std::runtime_error("invalid footage produced a scene");
}
}  // namespace

int main(int argc, char** argv) {
    cv::setNumThreads(2);
    const std::string pick = argc > 1 ? argv[1] : "";
    int errors = 0, ran = 0;
    auto test = [&](const char* name, auto fn, bool extra = false) {
        if (pick != name && pick != "--stress" && (!pick.empty() || extra)) return;
        ++ran;
        std::cout << name << std::flush;
        try {
            fn();
        } catch (const std::exception& e) {
            std::cout << " FAILED " << e.what() << std::endl;
            ++errors;
        }
    };
    test("arc", [] { solve({}); });
    test("portrait", [] { solve({24, 320, 480, 432, Motion::Slide}); });
    test("texture", [] {
        auto frames = render({2, 240, 160, 214});
        frames.resize(16, frames.front());
        for (auto& f : frames) std::fill(f.rgb.begin(), f.rgb.end(), 120);
        reject(frames);
    });
    test("repeat", [] {
        auto pair = render({2, 320, 240, 290});
        auto frames = pair;
        while (frames.size() < 24) frames.insert(frames.end(), pair.begin(), pair.end());
        reject(frames);
    });
    test("turn", [] { reject(render({20, 400, 280, 368, Motion::Turn})); });
    test("plane", [] { reject(render({22, 400, 280, 365, Motion::Slide, true})); });
    test("malformed", [] {
        reject({});
        auto frames = render({10, 240, 160, 214});
        frames.back().rgb.pop_back();
        reject(frames);
    });
    test("cancel", [] {
        struct Cancel {};
        auto frames = render({14, 320, 216, 288});
        try {
            (void)keepspace::reconstruct(frames, [](double p) { if (p > 0.1) throw Cancel{}; });
        } catch (const Cancel&) {
            std::cout << " passed" << std::endl;
            return;
        }
        throw std::runtime_error("cancellation swallowed");
    });
    test("circle", [] { solve({30, 640, 448, 565, Motion::Circle}); }, true);
    test("long", [] { solve({50, 640, 360, 520, Motion::Orbit, false, 1.6}); }, true);
    test("wide", [] { solve({32, 640, 416, 443, Motion::Orbit}); }, true);
    test("tele", [] { solve({32, 640, 416, 770, Motion::Orbit}); }, true);
    test("outliers", [] { solve({28, 480, 320, 430, Motion::Orbit, false, 1., true}); }, true);
    test("forward", [] { solve({30, 480, 320, 425, Motion::Forward}); }, true);
    test("static", [] { reject(render({20, 400, 280, 368, Motion::Static})); }, true);
    test("tiny", [] { reject(render({20, 400, 280, 368, Motion::Slide, false, 0.012})); }, true);
    test("cut", [] {
        auto frames = render({20, 400, 280, 368});
        cv::RNG rng(322);
        for (int i = 0; i < 12; ++i) {
            cv::Mat img(280, 400, CV_8UC3, frames[i].rgb.data());
            rng.fill(img, cv::RNG::UNIFORM, 0, 255);
        }
        reject(frames);
    }, true);
    std::cout << ran << " cases, " << errors << " failed" << std::endl;
    return errors || !ran ? 1 : 0;
}
