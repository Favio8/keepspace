#pragma once

#include "gaussian_math.h"

#include <numeric>

namespace keepspace::gs {

constexpr int minSeeds = 48;
constexpr int maxViews = 64;

struct Evidence {
    std::vector<View> training, validation;
    std::vector<Vec3> anchors;
};

inline Evidence prepare(const std::vector<Frame>& frames, const Scene& scene) {
    if (scene.cameras.size() < 4 || scene.cameras.size() > maxViews)
        throw std::runtime_error("能定位的画面数量不合适。请慢慢绕主体拍一圈，保持相邻画面重叠。");
    if (!std::isfinite(scene.reprojectionPx) || scene.reprojectionPx < 0 || scene.reprojectionPx > 4)
        throw std::runtime_error("不同角度的画面对不齐。请保持主体静止，移动时放慢速度。");

    Evidence evidence;
    auto& anchors = evidence.anchors;
    // Bound scratch space even if a future SfM backend supplies a very large map.
    constexpr std::size_t limit = 49152;
    const auto count = std::min(limit, scene.points.size());
    anchors.reserve(count);
    for (std::size_t i = 0; i < count; ++i) {
        const Point& p = scene.points[i * scene.points.size() / count];
        const Vec3 v{p.xyz[0], p.xyz[1], p.xyz[2]};
        if (p.observations >= 2 && p.errorPx >= 0 && p.errorPx <= 4 && finite(v))
            anchors.push_back(v);
    }
    if (anchors.size() < minSeeds)
        throw std::runtime_error("能从多个角度确认的细节太少。请靠近有纹理的主体，在明亮处补拍。");

    Vec3 origin;
    std::vector<float> sampleValues(anchors.size());
    for (int j = 0; j < 3; ++j) {
        for (std::size_t i = 0; i < anchors.size(); ++i) sampleValues[i] = anchors[i][j];
        origin[j] = median(sampleValues);
    }
    for (std::size_t i = 0; i < anchors.size(); ++i) sampleValues[i] = length(anchors[i] - origin);
    const float radius = median(sampleValues);
    if (!(radius > 1e-12f && radius < 1e12f))
        throw std::runtime_error("无法估计场景大小。请左右移动拍摄，避免只在原地转动手机。");

    auto cameras = scene.cameras;
    std::sort(cameras.begin(), cameras.end(), [](const Camera& a, const Camera& b) {
        return a.frameIndex < b.frameIndex;
    });
    std::vector<View> views;
    sampleValues.clear();
    int previous = -1;
    for (const Camera& c : cameras) {
        if (c.frameIndex <= previous || std::size_t(c.frameIndex) >= frames.size())
            throw std::runtime_error("拍摄角度和视频帧无法对应。请重新选择一段连续的视频。");
        previous = c.frameIndex;
        const Frame& f = frames[c.frameIndex];
        const int side = std::max(f.width, f.height);
        if (std::min(f.width, f.height) < 24 || side > 2048 ||
            f.rgb.size() != std::size_t(f.width * f.height * 3))
            throw std::runtime_error("有些视频帧无法读取。请重新导入清晰、完整的原片。");
        const auto row = [&](int i) {
            return Vec3{float(c.rotation[i]), float(c.rotation[i + 1]), float(c.rotation[i + 2])};
        };
        View v{&f, f.width, f.height, float(c.fx), float(c.fy), float(c.cx), float(c.cy),
               {}, {row(0), row(3), row(6)}};
        const Basis& r = v.axes;
        if (!(c.fx > side * 0.15 && c.fy > side * 0.15 && c.fx < side * 8 && c.fy < side * 8 &&
              c.cx >= 0 && c.cy >= 0 && c.cx < f.width && c.cy < f.height &&
              std::abs(length(r.x) - 1) < 0.002f && std::abs(length(r.y) - 1) < 0.002f &&
              std::abs(length(r.z) - 1) < 0.002f && length(cross(r.x, r.y) - r.z) < 0.002f &&
              std::abs(dot(r.x, r.y)) < 0.002f))
            throw std::runtime_error("无法还原拍摄方向。请使用同一镜头拍摄，途中不要变焦。");
        // C = -R^T t. Subtract the origin in double precision before scaling the scene.
        for (int j = 0; j < 3; ++j) {
            double eye = -origin[j];
            for (int k = 0; k < 3; ++k) eye -= c.rotation[k * 3 + j] * c.translation[k];
            v.eye[j] = float(eye);
        }
        if (!finite(v.eye) || !std::isfinite(length(v.eye)))
            throw std::runtime_error("无法还原拍摄位置。请保持手机稳定，沿弧线重新拍摄。");
        sampleValues.push_back(length(v.eye));
        views.push_back(v);
    }
    const float scale = 2.5f / std::max(radius, median(sampleValues));
    const int n = int(views.size()), held = std::clamp(n / 8, 1, 4);
    int next = 0;
    for (int i = 0; i < n; ++i) {
        auto& v = views[i];
        v.eye = v.eye * scale;
        if (!(length(v.eye) < 50))
            throw std::runtime_error("部分画面的位置偏差过大。请连续缓慢地移动手机，避免突然切换角度。");
        if (i == ((2 * next + 1) * n) / (2 * held)) {
            evidence.validation.push_back(v);
            ++next;
        } else {
            evidence.training.push_back(v);
        }
    }
    // A repeated still image can otherwise have extremely high validation PSNR.
    const Frame* first = evidence.training.front().frame;
    const Frame* second = nullptr;
    bool distinct = false;
    for (const auto& view : evidence.training) {
        if (view.frame->rgb == first->rgb) continue;
        if (!second) second = view.frame;
        else if (view.frame->rgb != second->rgb) { distinct = true; break; }
    }
    if (!distinct)
        throw std::runtime_error("拍摄画面重复，无法确认立体细节。请围绕主体移动，拍下几个不同角度。");
    for (auto& p : anchors) p = (p - origin) * scale;
    anchors.erase(std::remove_if(anchors.begin(), anchors.end(), [](Vec3 v) {
        return !finite(v) || length(v) > 20;
    }), anchors.end());
    return evidence;
}

struct Seed {
    Vec3 p, color;
    float pixel = 0;  // World size of a source pixel at this depth.
};

// Fixed-size nearest-neighbor queries on a balanced tree. The index array is a
// permutation, so re-ordering observations never invalidates a point id.
class Neighbors {
public:
    static constexpr int k = 10;
    struct Matches {
        int ids[k]{};
        float d2[k]{};
        int count = 0;
        void insert(int index, float distance) {
            if (count == k && distance >= d2[k - 1]) return;
            int at = std::min(count, k - 1);
            while (at && d2[at - 1] > distance) {
                ids[at] = ids[at - 1];
                d2[at] = d2[at - 1];
                --at;
            }
            ids[at] = index;
            d2[at] = distance;
            count = std::min(k, count + 1);
        }
    };

    explicit Neighbors(const std::vector<Seed>& seeds) : points(seeds), order(seeds.size()) {
        std::iota(order.begin(), order.end(), 0);
        build(0, int(order.size()), 0);
    }
    Matches nearest(int id) const {
        Matches m;
        search(id, 0, int(order.size()), 0, m);
        return m;
    }

private:
    const std::vector<Seed>& points;
    std::vector<int> order;

    void build(int first, int last, int axis) {
        if (last - first <= 1) return;
        const int middle = (first + last) / 2;
        std::nth_element(order.begin() + first, order.begin() + middle, order.begin() + last,
                         [&](int a, int b) { return points[a].p[axis] < points[b].p[axis]; });
        build(first, middle, (axis + 1) % 3);
        build(middle + 1, last, (axis + 1) % 3);
    }
    void search(int id, int first, int last, int axis, Matches& m) const {
        if (first >= last) return;
        const int middle = (first + last) / 2, index = order[middle];
        const Vec3 delta = points[id].p - points[index].p;
        if (id != index) m.insert(index, dot(delta, delta));
        const float s = delta[axis];
        const int next = (axis + 1) % 3;
        search(id, s < 0 ? first : middle + 1, s < 0 ? middle : last, next, m);
        if (m.count < k || s * s < m.d2[k - 1])
            search(id, s < 0 ? middle + 1 : first, s < 0 ? last : middle, next, m);
    }
};


// Each cell holds the nearest measured depth. Dense samples are never used
// recursively to support new geometry.
struct DepthGrid {
    struct Hit { float u = 0, v = 0, z = 0; };
    int pitch, width, height;
    std::vector<Hit> cells;
    DepthGrid(const View& view, const std::vector<Vec3>& points, int cell)
        : pitch(cell), width((view.width + pitch - 1) / pitch),
          height((view.height + pitch - 1) / pitch), cells(width * height) {
        for (Vec3 p : points) {
            float u, v, z;
            if (!view.project(p, u, v, z)) continue;
            Hit& h = cells[(int(v) / pitch) * width + int(u) / pitch];
            if (!h.z || z < h.z) h = {u, v, z};
        }
    }
    bool occluded(float u, float v, float z) const {
        const auto& hit = cells[(int(v) / pitch) * width + int(u) / pitch];
        return hit.z && hit.z < z * 0.94f;
    }
};

inline std::vector<Seed> filterAnchors(Evidence& data, int budget, const Progress& progress) {
    std::vector<DepthGrid> maps;
    for (const auto& view : data.training)
        maps.emplace_back(view, data.anchors, std::max(2, std::max(view.width, view.height) / 80));

    // Re-sample from training views only. SfM track colors can include held-out frames.
    std::vector<Seed> seeds;
    std::vector<float> values;
    for (std::size_t i = 0; i < data.anchors.size(); ++i) {
        if ((i & 511) == 0) report(progress, 0.01 + 0.08 * i / data.anchors.size());
        const Vec3 p = data.anchors[i];
        Vec3 colors[maxViews], rays[maxViews];
        float pixels[maxViews];
        int n = 0;
        for (std::size_t j = 0; j < data.training.size(); ++j) {
            const auto& view = data.training[j];
            float u, v, z;
            if (!view.project(p, u, v, z) || maps[j].occluded(u, v, z)) continue;
            colors[n] = sample(*view.frame, u, v);
            rays[n] = unit(p - view.eye);
            pixels[n++] = z / std::max(view.fx, view.fy);
        }
        if (n < 2) continue;
        values.resize(n);
        Vec3 robust;
        for (int c = 0; c < 3; ++c) {
            for (int j = 0; j < n; ++j) values[j] = colors[j][c];
            robust[c] = median(values);
        }
        int support = 0;
        float parallax = 0, pixel = 0;
        Vec3 first, sum;
        for (int j = 0; j < n; ++j) {
            if (absMean(colors[j] - robust) > 0.115f) continue;
            if (!support) first = rays[j];
            parallax = std::max(parallax, length(cross(first, rays[j])));
            sum += colors[j];
            pixel += pixels[j];
            ++support;
        }
        if (support >= 2 && support * 3 >= n && parallax > 0.006f)
            seeds.push_back({p, sum / float(support), pixel / support});
    }
    if (seeds.size() < minSeeds)
        throw std::runtime_error("不同角度下能对上的细节太少。请围绕静止的主体移动，不要只转动手机。");

    // Remove isolated tracks and repeated triangulations before estimating splat sizes.
    const Neighbors tree(seeds);
    std::vector<bool> repeated(seeds.size());
    std::vector<float> distances(seeds.size());
    for (int i = 0; i < int(seeds.size()); ++i) {
        if ((i & 1023) == 0) report(progress, 0.09 + 0.04 * i / seeds.size());
        const auto m = tree.nearest(i);
        distances[i] = std::sqrt(m.d2[3]);
        for (int j = 0; j < m.count && m.d2[j] < 0.36f * seeds[i].pixel * seeds[i].pixel; ++j)
            if (m.ids[j] < i) repeated[i] = true;
    }
    values = distances;
    const float typical = median(values);
    std::vector<Seed> clean;
    for (int i = 0; i < int(seeds.size()); ++i) {
        if (!repeated[i] && distances[i] < std::max(6 * typical, 8 * seeds[i].pixel))
            clean.push_back(seeds[i]);
    }
    if (clean.size() < minSeeds)
        throw std::runtime_error("可靠的空间位置太少。请保持主体完整入镜，增加几个不同角度。");
    if (int(clean.size()) > budget) {
        // Stratify rather than taking the first tracks from a single key frame.
        for (int i = 0; i < budget; ++i) clean[i] = clean[i * clean.size() / budget];
        clean.resize(budget);
    }
    data.anchors.clear();
    for (const auto& seed : clean) data.anchors.push_back(seed.p);
    return clean;
}


struct Plane {
    // Inverse camera depth on a plane is affine in pixel coordinates.
    float inverse = 0, du = 0, dv = 0;
};

// Interpolate only inside a measured triangle. Limit its diameter, depth
// discontinuity and slant so an object edge cannot grow an arbitrary billboard.
inline bool triangle(const DepthGrid& map, const View& view, float u, float v, Plane& plane) {
    using Hit = DepthGrid::Hit;
    Hit near[8]{};
    float d2[8]{};
    const int x = int(u) / map.pitch, y = int(v) / map.pitch;
    for (int j = std::max(0, y - 3); j <= std::min(y + 3, map.height - 1); ++j) {
        for (int i = std::max(0, x - 3); i <= std::min(x + 3, map.width - 1); ++i) {
            const Hit h = map.cells[j * map.width + i];
            if (!h.z) continue;
            const float dx = h.u - u, dy = h.v - v, r2 = dx * dx + dy * dy;
            const int bin = 4 * (dy > 0) + 2 * (dx > 0) + (std::abs(dx) > std::abs(dy));
            if (!near[bin].z || r2 < d2[bin]) {
                near[bin] = {dx, dy, h.z};
                d2[bin] = r2;
            }
        }
    }
    const float focal = std::max(view.fx, view.fy);
    float best = float(12 * map.pitch * map.pitch);
    for (int i = 0; i < 6; ++i) {
        const Hit a = near[i];
        if (!a.z || d2[i] >= best) continue;
        for (int j = i + 1; j < 7; ++j) {
            const Hit b = near[j];
            if (!b.z || d2[j] >= best) continue;
            const float ab = a.u * b.v - a.v * b.u;
            for (int k = j + 1; k < 8; ++k) {
                const Hit c = near[k];
                if (!c.z || d2[k] >= best) continue;
                const float bc = b.u * c.v - b.v * c.u, ca = c.u * a.v - c.v * a.u;
                const float det = ab + bc + ca, size = std::max({d2[i], d2[j], d2[k]});
                if (ab * det < 0 || bc * det < 0 || ca * det < 0 ||
                    std::abs(det) < 0.25f * size || std::abs(det) < 1) continue;
                const float dz = std::max({a.z, b.z, c.z}) / std::min({a.z, b.z, c.z}) - 1;
                if (dz > 0.02f + 2.5f * std::sqrt(size) / focal) continue;
                Plane p{(bc / a.z + ca / b.z + ab / c.z) / det,
                        ((b.v - c.v) / a.z + (c.v - a.v) / b.z + (a.v - b.v) / c.z) / det,
                        ((c.u - b.u) / a.z + (a.u - c.u) / b.z + (b.u - a.u) / c.z) / det};
                if ((p.du * p.du + p.dv * p.dv) * focal * focal > 5 * p.inverse * p.inverse) continue;
                best = size;
                plane = p;
            }
        }
    }
    return plane.inverse > 0;
}

inline bool matchPatch(const View& ref, float x, float y, Plane plane,
                       const std::vector<const View*>& partners, Seed& seed) {
    const float r = std::max(1.f, std::max(ref.width, ref.height) / 300.f);
    const float dx[] = {0, r, -r, 0, 0}, dy[] = {0, 0, 0, r, -r};
    Vec3 world[5], colors[5];
    for (int i = 0; i < 5; ++i) {
        const float inverse = plane.inverse + plane.du * dx[i] + plane.dv * dy[i];
        if (!(inverse > 0)) return false;
        world[i] = ref.eye + ref.ray(x + dx[i], y + dy[i]) / inverse;
        colors[i] = sample(*ref.frame, x + dx[i], y + dy[i]);
    }
    const Vec3 ray = unit(world[0] - ref.eye);
    Vec3 sum = colors[0];
    int valid = 0;
    for (const View* other : partners) {
        const Vec3 direction = unit(world[0] - other->eye);
        if (dot(ray, direction) < 0.6f || length(cross(ray, direction)) < 0.009f) continue;
        Vec3 center;
        float error = 0;
        for (int i = 0; i < 5; ++i) {
            float u, v, z;
            if (!other->project(world[i], u, v, z)) { error = 1; break; }
            const Vec3 color = sample(*other->frame, u, v);
            const float diff = absMean(color - colors[i]);
            if (i == 0) {
                if (diff > 0.085f) { error = 1; break; }
                center = color;
            }
            error += diff;
        }
        if (error > 5 * 0.055f) continue;
        sum += center;
        if (++valid == 2) {
            seed = {world[0], sum / 3.f, 1 / (plane.inverse * std::max(ref.fx, ref.fy))};
            return true;
        }
    }
    return false;
}

inline void densify(std::vector<Seed>& seeds, const Evidence& data, int budget, const Progress& progress) {
    const auto& training = data.training;
    const int refs = std::min(8, int(training.size()));
    for (int j = 0; j < refs && int(seeds.size()) < budget; ++j) {
        // Visit the middle, then spread the remaining trial grids across the take.
        const int slot = (j + refs / 2) % refs;
        const auto& ref = training[slot * (training.size() - 1) / (refs - 1)];
        std::vector<const View*> partners;
        for (const View& v : training) if (&v != &ref) partners.push_back(&v);
        const auto score = [&](const View* v) {
            return std::abs(length(v->eye - ref.eye) - 0.22f) + 1.f - dot(v->axes.z, ref.axes.z);
        };
        std::stable_sort(partners.begin(), partners.end(), [&](const View* a, const View* b) {
            return score(a) < score(b);
        });
        if (partners.size() > 8) partners.resize(8);

        const int side = std::max(ref.width, ref.height);
        const float area = float(ref.width * ref.height);
        const float density = 0.4f + 0.95f * j / (refs - 1);
        const float gap = std::max(1.5f, std::sqrt(area / (budget * density)));
        const int w = int(ref.width / gap), h = int(ref.height / gap);
        if (w * h == 0) continue;
        const int bin = std::clamp(int(std::sqrt(area / data.anchors.size())), std::max(2, side / 80),
                                   std::max(2, side / 25));
        const DepthGrid map(ref, data.anchors, bin);
        std::vector<bool> taken(w * h);
        // Mask candidates close to a projected seed, including those added in other views.
        for (const auto& seed : seeds) {
            float u, v, z;
            if (!ref.project(seed.p, u, v, z)) continue;
            const int x = int(u / gap), y = int(v / gap);
            for (int row = std::max(0, y - 1); row <= std::min(y + 1, h - 1); ++row) {
                for (int col = std::max(0, x - 1); col <= std::min(x + 1, w - 1); ++col) {
                    const float dx = (col + 0.5f) * gap - u, dy = (row + 0.5f) * gap - v;
                    if (dx * dx + dy * dy < 0.59f * gap * gap) taken[row * w + col] = true;
                }
            }
        }
        // A coprime stride avoids concentrating the last few slots at the top of the image.
        int stride = std::max(1, int(0.618f * w * h));
        while (std::gcd(stride, w * h) > 1) ++stride;
        const float margin = std::max(2.f, side / 300.f + 1);
        for (int i = 0, cell = 0; i < w * h && int(seeds.size()) < budget;
             ++i, cell = (cell + stride) % (w * h)) {
            if ((i & 1023) == 0) report(progress, 0.13 + 0.15 * (j + double(i) / (w * h)) / refs);
            if (taken[cell]) continue;
            const float x = (cell % w + 0.5f) * gap, y = (cell / w + 0.5f) * gap;
            if (x < margin || y < margin || x >= ref.width - margin || y >= ref.height - margin) continue;
            Plane plane;
            Seed candidate;
            if (triangle(map, ref, x, y, plane) && matchPatch(ref, x, y, plane, partners, candidate))
                seeds.push_back(candidate);
        }
    }
}


// Approximate the least-variance direction of a local second moment matrix
// with its largest cofactor. A noisy/non-planar neighborhood gets more thickness.
inline Gaussian initialize(const std::vector<Seed>& seeds, int id, const Neighbors::Matches& m) {
    const Seed& s = seeds[id];
    Vec3 rows[3];
    for (int j = 0; j < m.count; ++j) {
        const Vec3 d = seeds[m.ids[j]].p - s.p;
        const Vec3 v = d / std::sqrt(std::max(m.d2[3], std::max(m.d2[j], 1e-16f)));
        for (int k = 0; k < 3; ++k) rows[k] += v * v[k];
    }
    Vec3 n;
    for (int j = 0; j < 3; ++j) {
        const Vec3 candidate = cross(rows[j], rows[(j + 1) % 3]);
        if (dot(candidate, candidate) > dot(n, n)) n = candidate;
    }
    const bool degenerate = length(n) < 1e-5f;
    n = degenerate ? Vec3{0, 0, 1} : unit(n);
    const Vec3 x = unit(cross(std::abs(n.y) < 0.8f ? Vec3{0, 1, 0} : Vec3{1, 0, 0}, n));
    float normalVariance = 0;
    for (int j = 0; j < 3; ++j) normalVariance += n[j] * dot(n, rows[j]);
    const float thickness = degenerate ? 0.85f :
        std::clamp(0.17f + 0.55f * std::sqrt(std::max(0.f, normalVariance)), 0.17f, 0.85f);
    const float spacing = 0.42f * std::sqrt(m.d2[3]) + 0.31f * std::sqrt(m.d2[7]);
    const float radius = std::min(0.14f, std::clamp(spacing, 0.65f * s.pixel, 22 * s.pixel));
    return {s.p, s.color, {radius, radius, radius * thickness}, {x, cross(n, x), n}, 0.74f};
}

inline std::vector<Gaussian> seedModel(Evidence& data, int budget, const Progress& progress) {
    auto seeds = filterAnchors(data, budget, progress);
    seeds.reserve(budget);
    densify(seeds, data, budget, progress);
    report(progress, 0.28);
    const Neighbors tree(seeds);
    std::vector<Gaussian> model;
    model.reserve(seeds.size());
    for (int i = 0; i < int(seeds.size()); ++i) {
        if ((i & 1023) == 0) report(progress, 0.28 + 0.04 * i / seeds.size());
        model.push_back(initialize(seeds, i, tree.nearest(i)));
    }
    return model;
}

}  // namespace keepspace::gs
