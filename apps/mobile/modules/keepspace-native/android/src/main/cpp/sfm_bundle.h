#pragma once

#include "sfm_geometry.h"

namespace keepspace::sfm {

// A bounded, shared-intrinsics bundle adjustment. Eliminate independent
// 3-D points with a Schur complement; the only dense solve is <= 379 x 379.
// The first seed camera is fixed. Restore the seed baseline after each step
// to keep the unobservable similarity scale out of the exported trajectory.
class Bundle {
    struct Measurement {
        Observation o;
        V cross[6];  // camera-to-point block of J' W J
    };
    struct Landmark {
        int track, begin, end;
        M inverse;
        V rhs, focalCross, proposed;
    };
    Map& map;
    std::vector<Measurement> obs;
    std::vector<Landmark> points;
    std::vector<int> offset;
    int focalIndex = 0;
    bool freeFocal = false;
    double damping = 5e-4;

    static double loss(double e2) {
        // Huber transition at one pixel.
        return e2 <= 1. ? e2 : 2. * std::sqrt(e2) - 1.;
    }

    void selectTracks() {
        constexpr int maxPoints = 2800, maxObservations = 14;
        std::vector<int> usable;
        for (int i = 0; i < int(map.tracks.size()); ++i)
            if (map.tracks[i].support >= (map.registered < 5 ? 2 : 3)) usable.push_back(i);
        const int count = std::min(maxPoints, int(usable.size()));
        points.reserve(count);
        obs.reserve(count * std::min(map.registered, maxObservations));
        for (int i = 0; i < count; ++i) {
            // Sample across all birth times, including newly visible regions.
            int id = usable[i * usable.size() / count];
            const auto& track = map.tracks[id];
            std::array<Observation, kMaxViews> valid;
            int n = 0;
            for (const auto& o : track.obs) {
                const auto& pose = map.poses[o.view];
                if (pose.known && error2(map.k, pose, track.xyz, o.pixel) < sqr(3.5))
                    valid[n++] = o;
            }
            if (n < 2) continue;
            int begin = int(obs.size());
            const int keep = std::min(maxObservations, n);
            for (int j = 0; j < keep; ++j)
                obs.push_back({valid[j * (n - 1) / (keep - 1)], {}});
            points.push_back({id, begin, int(obs.size()), {}, {}, {}, {}});
        }
    }

    // Camera increments are left-multiplicative: q' = exp(dw) q + dt.
    // The focal parameter is log(f), shared by every upright video frame.
    double linearize(cv::Mat& h, cv::Mat& b) {
        double cost = 0.;
        const auto& k = map.k;
        for (auto& p : points) {
            M pp = M::zeros();
            p.rhs = p.focalCross = V(0., 0., 0.);
            const V x = map.tracks[p.track].xyz;
            for (int j = p.begin; j < p.end; ++j) {
                auto& m = obs[j];
                const auto& pose = map.poses[m.o.view];
                const int start = offset[m.o.view];
                V q = pose.apply(x);
                double s = k.f / q[2], fu = s * q[0], fv = s * q[1];
                double du = m.o.pixel.x - k.cx() - fu, dv = m.o.pixel.y - k.cy() - fv;
                double e2 = du * du + dv * dv;
                cost += loss(e2);
                double w = e2 <= 1. ? 1. : 1. / std::sqrt(e2);
                V u(s, 0., -fu / q[2]), v(0., s, -fv / q[2]);
                V px = pose.r.t() * u, py = pose.r.t() * v;
                pp += w * (px * px.t() + py * py.t());
                p.rhs += w * (du * px + dv * py);
                if (freeFocal) {
                    p.focalCross += w * (fu * px + fv * py);
                    h.at<double>(focalIndex, focalIndex) += w * (fu * fu + fv * fv);
                    b.at<double>(focalIndex) += w * (du * fu + dv * fv);
                }
                if (start < 0) continue;
                V ru = q.cross(u), rv = q.cross(v);
                const double a[] = {ru[0], ru[1], ru[2], u[0], u[1], u[2]};
                const double d[] = {rv[0], rv[1], rv[2], v[0], v[1], v[2]};
                for (int l = 0; l < 6; ++l) {
                    double wa = w * a[l], wd = w * d[l];
                    m.cross[l] = wa * px + wd * py;
                    b.at<double>(start + l) += wa * du + wd * dv;
                    double* row = h.ptr<double>(start + l);
                    for (int r = 0; r < 6; ++r) row[start + r] += wa * a[r] + wd * d[r];
                    if (freeFocal) row[focalIndex] += wa * fu + wd * fv;
                }
            }
            for (int k0 = 0; k0 < 3; ++k0) pp(k0, k0) *= 1. + damping;
            p.inverse = pp.inv(cv::DECOMP_CHOLESKY);
            V z = p.inverse * p.rhs;
            if (freeFocal) {
                b.at<double>(focalIndex) -= p.focalCross.dot(z);
                h.at<double>(focalIndex, focalIndex) -= p.focalCross.dot(p.inverse * p.focalCross);
            }
            for (int j = p.begin; j < p.end; ++j) {
                int start = offset[obs[j].o.view];
                if (start < 0) continue;
                for (int l = 0; l < 6; ++l) {
                    double* row = h.ptr<double>(start + l);
                    const V& block = obs[j].cross[l];
                    b.at<double>(start + l) -= block.dot(z);
                    V inv = p.inverse * block;
                    if (freeFocal) row[focalIndex] -= inv.dot(p.focalCross);
                    for (int r = j; r < p.end; ++r) {
                        int other = offset[obs[r].o.view];
                        if (other < 0) continue;
                        for (int m = 0; m < 6; ++m) row[other + m] -= inv.dot(obs[r].cross[m]);
                    }
                }
            }
        }
        if (freeFocal) {
            double prior = std::log(0.9 * k.edge() / k.f);
            h.at<double>(focalIndex, focalIndex) += 30.;
            b.at<double>(focalIndex) += 30. * prior;
            cost += 30. * sqr(prior);
        }
        for (int i = 0; i < h.rows; ++i) {
            double* row = h.ptr<double>(i);
            for (int j = 0; j < i; ++j) row[j] = h.at<double>(j, i);
            row[i] += damping * std::max(1., row[i]);
        }
        return cost;
    }

    double tryStep(const cv::Mat& step, double oldCost) {
        Calibration k = map.k;
        double df = freeFocal ? step.at<double>(focalIndex) : 0.;
        k.f *= std::exp(df);
        if (!(k.f >= 0.52 * k.edge() && k.f <= 1.72 * k.edge())) return -1.;
        std::vector<Pose> poses = map.poses;
        for (int i = 0; i < int(poses.size()); ++i) {
            if (offset[i] < 0) continue;
            const auto* d = step.ptr<double>(offset[i]);
            M dr;
            cv::Rodrigues(V(d), dr);
            poses[i].r = dr * poses[i].r;
            poses[i].t = dr * poses[i].t + V(d + 3);
        }
        double cost = freeFocal ? 30. * sqr(std::log(0.9 * k.edge() / k.f)) : 0.;
        for (auto& p : points) {
            V g = p.rhs - df * p.focalCross;
            for (int j = p.begin; j < p.end; ++j) {
                int start = offset[obs[j].o.view];
                if (start < 0) continue;
                for (int l = 0; l < 6; ++l) g -= step.at<double>(start + l) * obs[j].cross[l];
            }
            p.proposed = map.tracks[p.track].xyz + p.inverse * g;
            for (int j = p.begin; j < p.end; ++j) {
                const auto& o = obs[j].o;
                cost += loss(error2(k, poses[o.view], p.proposed, o.pixel));
            }
            if (!(cost <= oldCost)) return -1.;
        }
        double baseline = cv::norm(poses[map.scaleView].t);
        if (!(baseline > 0.5 && baseline < 2.)) return -1.;
        map.k = k;
        map.poses = std::move(poses);
        for (auto& p : points) map.tracks[p.track].xyz = p.proposed;
        for (auto& pose : map.poses) pose.t /= baseline;
        for (auto& track : map.tracks) if (track.support) track.xyz /= baseline;
        return (oldCost - cost) / std::max(oldCost, 1.);
    }

public:
    explicit Bundle(Map& data) : map(data), offset(map.poses.size(), -1) {
        for (int i = 0; i < int(map.poses.size()); ++i) {
            const auto& pose = map.poses[i];
            if (!pose.known || i == map.origin) continue;
            offset[i] = focalIndex;
            focalIndex += 6;
            if (map.registered >= 4 && pose.r(2, 2) < std::cos(1.6 * kRad)) freeFocal = true;
        }
        selectTracks();
    }

    void optimize(int iterations, const std::function<void(int)>& checkpoint) {
        if (points.size() < kMinPose) return;
        int n = focalIndex + int(freeFocal);
        cv::Mat h(n, n, CV_64F), b(n, 1, CV_64F), step;
        for (int i = 0; i < iterations; ++i) {
            checkpoint(i);
            h.setTo(0);
            b.setTo(0);
            double cost = linearize(h, b);
            double gain = cv::solve(h, b, step, cv::DECOMP_CHOLESKY) ? tryStep(step, cost) : -1.;
            if (gain >= 0.) {
                damping = std::max(1e-9, damping * 0.28);
                if (gain < 1e-6) break;
            } else {
                damping *= 8.;
                if (damping > 1.) break;
            }
        }
    }
};

}  // namespace keepspace::sfm
