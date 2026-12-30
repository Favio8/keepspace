#include "reconstruction.h"
#include "yuv_convert.h"

#include <android/bitmap.h>
#include <jni.h>
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

#include <algorithm>
#include <cmath>
#include <memory>
#include <stdexcept>
#include <utility>

namespace {
using namespace keepspace;

struct Candidate {
    Frame frame;
    cv::Mat thumbnail;
    double score = 0;
};

// One opaque handle per conversion. Only the Kotlin worker thread accesses it.
// Cancel and thermal changes are relayed through progress, never by freeing a live handle.
struct Session {
    std::vector<Candidate> windows;
    Result result;
};

Session& session(jlong addr) {
    if (!addr) throw std::runtime_error("本机生成已结束");
    return *reinterpret_cast<Session*>(addr);
}

class Pixels {
public:
    Pixels(JNIEnv* env, jobject bitmap) : env_(env), bitmap_(bitmap) {
        if (AndroidBitmap_getInfo(env, bitmap, &info) != ANDROID_BITMAP_RESULT_SUCCESS ||
            info.format != ANDROID_BITMAP_FORMAT_RGBA_8888 ||
            info.width < 48 || info.height < 48 || info.width > 1024 || info.height > 1024 ||
            AndroidBitmap_lockPixels(env, bitmap, &data) != ANDROID_BITMAP_RESULT_SUCCESS)
            throw std::runtime_error("无法读取视频帧，请换一段普通的彩色视频");
    }
    ~Pixels() { AndroidBitmap_unlockPixels(env_, bitmap_); }
    AndroidBitmapInfo info{};
    void* data = nullptr;
private:
    JNIEnv* env_;
    jobject bitmap_;
};

template <typename T, typename Fn>
T guard(JNIEnv* env, T fallback, Fn fn) {
    try {
        return fn();
    } catch (const std::bad_alloc&) {
        if (!env->ExceptionCheck()) env->ThrowNew(env->FindClass("java/lang/IllegalStateException"),
            "运行内存不足，请关闭其他应用或选用快速模式");
    } catch (const cv::Exception&) {
        if (!env->ExceptionCheck()) env->ThrowNew(env->FindClass("java/lang/IllegalStateException"),
            "无法匹配这些画面，请在光线稳定的地方缓慢移动拍摄");
    } catch (const std::exception& e) {
        if (!env->ExceptionCheck()) env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), e.what());
    } catch (...) {
        if (!env->ExceptionCheck()) env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), "本机生成中断，原片已保留");
    }
    return fallback;
}

// Prefer contrast after a light denoise. Compression grain alone must not
// improve a frame's score. Shadows and blown windows reduce, not veto, a view.
double quality(const cv::Mat& gray) {
    cv::Mat small, dx, dy;
    cv::GaussianBlur(gray, small, cv::Size(5,5), 1.2);
    cv::Sobel(small, dx, CV_32F, 1, 0, 3);
    cv::Sobel(small, dy, CV_32F, 0, 1, 3);
    cv::magnitude(dx, dy, dx);
    cv::Scalar mean, stdev;
    cv::meanStdDev(small, mean, stdev);
    if (mean[0] < 9 || mean[0] > 249 || stdev[0] < 4) return 0;
    const double textured = cv::countNonZero(dx > 22) / double(dx.total());
    if (textured < 0.003) return 0;
    const double clipped = (cv::countNonZero(small < 8) + cv::countNonZero(small > 247)) / double(small.total());
    return std::min(cv::mean(dx)[0], 80.0) * std::sqrt(textured) * (1.0 - 0.7 * clipped);
}

std::vector<Frame> selectViews(Session& state) {
    std::vector<Frame> frames;
    cv::Mat previous;
    for (Candidate& sample : state.windows) {
        if (sample.score <= 0) continue;
        if (!previous.empty()) {
            cv::Mat delta;
            cv::absdiff(previous, sample.thumbnail, delta);
            if (cv::mean(delta)[0] < 1.4) continue;
        }
        previous = sample.thumbnail;
        frames.push_back(std::move(sample.frame));
    }
    state.windows.clear();
    if (frames.size() < 8) throw std::runtime_error("清晰且不同的视角太少，请保持光线充足并绕着主体移动");
    return frames;
}
}  // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_app_keepspace_nativecore_NativeScene_create(JNIEnv* env, jobject) {
    return guard<jlong>(env, 0, [] {
        cv::setNumThreads(2);
        return reinterpret_cast<jlong>(new Session());
    });
}

extern "C" JNIEXPORT void JNICALL
Java_app_keepspace_nativecore_NativeScene_destroy(JNIEnv*, jobject, jlong address) {
    delete reinterpret_cast<Session*>(address);
}

extern "C" JNIEXPORT void JNICALL
Java_app_keepspace_nativecore_NativeScene_clearViews(JNIEnv* env, jobject, jlong addr) {
    guard<int>(env, 0, [&] {
        session(addr).windows.clear();
        return 0;
    });
}

extern "C" JNIEXPORT jboolean JNICALL
Java_app_keepspace_nativecore_NativeScene_convertYuv(
    JNIEnv* env,
    jobject,
    jobject bitmap,
    jobject yBuf,
    jobject uBuf,
    jobject vBuf,
    jintArray layoutArray
) {
    try {
        if (!bitmap || !yBuf || !uBuf || !vBuf || !layoutArray) return JNI_FALSE;
        if (env->GetArrayLength(layoutArray) < 13) return JNI_FALSE;
        jint raw[13]{};
        env->GetIntArrayRegion(layoutArray, 0, 13, raw);
        if (env->ExceptionCheck()) {
            env->ExceptionClear();
            return JNI_FALSE;
        }
        const auto* yPtr = static_cast<const std::uint8_t*>(env->GetDirectBufferAddress(yBuf));
        const auto* uPtr = static_cast<const std::uint8_t*>(env->GetDirectBufferAddress(uBuf));
        const auto* vPtr = static_cast<const std::uint8_t*>(env->GetDirectBufferAddress(vBuf));
        const auto yCap = static_cast<std::int64_t>(env->GetDirectBufferCapacity(yBuf));
        const auto uCap = static_cast<std::int64_t>(env->GetDirectBufferCapacity(uBuf));
        const auto vCap = static_cast<std::int64_t>(env->GetDirectBufferCapacity(vBuf));
        if (!yPtr || !uPtr || !vPtr || yCap <= 0 || uCap <= 0 || vCap <= 0) return JNI_FALSE;

        Pixels px(env, bitmap);
        YuvLayout layout{
            raw[0], raw[1], raw[2], raw[3], raw[4],
            raw[5] != 0, raw[6] != 0,
            raw[7], raw[8], raw[9], raw[10], raw[11], raw[12]
        };
        const bool ok = keepspace::convertYuv420ToRgba(
            static_cast<std::uint8_t*>(px.data),
            static_cast<int>(px.info.width),
            static_cast<int>(px.info.height),
            static_cast<int>(px.info.stride),
            yPtr, yCap, uPtr, uCap, vPtr, vCap,
            layout
        );
        return ok ? JNI_TRUE : JNI_FALSE;
    } catch (...) {
        return JNI_FALSE;
    }
}

extern "C" JNIEXPORT jdouble JNICALL
Java_app_keepspace_nativecore_NativeScene_offer(JNIEnv* env, jobject, jlong addr, jobject bitmap, jint slot, jlong timeUs) {
    return guard<double>(env, 0, [&] {
        auto& s = session(addr);
        if (slot < 0 || slot >= 64) throw std::runtime_error("已达到手机画面预算");
        if (s.windows.size() <= size_t(slot)) s.windows.resize(slot+1);
        auto& candidate = s.windows[slot];
        Pixels px(env, bitmap);
        cv::Mat rgba(px.info.height, px.info.width, CV_8UC4, px.data, px.info.stride), gray;
        cv::cvtColor(rgba, gray, cv::COLOR_RGBA2GRAY);
        const double score = quality(gray);
        if (score <= candidate.score) return 0.0;
        candidate.frame = Frame{gray.cols, gray.rows, timeUs, {}};
        candidate.frame.rgb.resize(gray.total()*3);
        cv::Mat rgb(gray.rows, gray.cols, CV_8UC3, candidate.frame.rgb.data());
        cv::cvtColor(rgba, rgb, cv::COLOR_RGBA2RGB);
        cv::resize(gray, candidate.thumbnail, cv::Size(64,48), 0, 0, cv::INTER_AREA);
        candidate.score = score;
        return score;
    });
}

extern "C" JNIEXPORT jdoubleArray JNICALL
Java_app_keepspace_nativecore_NativeScene_fit(JNIEnv* env, jobject self, jlong addr, jint cap, jint steps) {
    return guard<jdoubleArray>(env, nullptr, [&]() -> jdoubleArray {
        auto& s = session(addr);
        auto frames = selectViews(s);
        const auto clazz = env->GetObjectClass(self);
        const auto advance = env->GetMethodID(clazz, "advance", "(ID)V");
        if (!advance) return nullptr;
        const auto notifier = [&](int stage) {
            return [&, stage](double fraction) {
                env->CallVoidMethod(self, advance, stage, std::clamp(fraction, 0., 1.));
                if (env->ExceptionCheck()) throw std::runtime_error("已停止本机生成");
            };
        };
        auto scene = keepspace::reconstruct(frames, notifier(1));
        if (scene.cameras.size() < 4 || scene.points.size() < 64 ||
            !std::isfinite(scene.reprojectionPx)) throw std::runtime_error("有效视角不足，请侧向移动并保持画面重叠");
        s.result = keepspace::train(frames, scene, cap, steps, notifier(2));
        const auto& r = s.result;
        if (r.splats.empty() || r.splats.size()%32 || r.splats.size()/32 > 32768)
            throw std::runtime_error("本机模型数据不完整");
        const double values[] = {r.position[0],r.position[1],r.position[2],r.target[0],r.target[1],r.target[2],
            r.up[0],r.up[1],r.up[2],r.fov,r.psnr,double(r.steps),double(scene.cameras.size()),double(frames.size()),
            scene.reprojectionPx, double(scene.points.size())};
        for (const auto value : values)
            if (!std::isfinite(value)) throw std::runtime_error("视角不稳定，请放慢速度重拍");
        auto out = env->NewDoubleArray(16);
        if (out) env->SetDoubleArrayRegion(out, 0, 16, values);
        return out;
    });
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_app_keepspace_nativecore_NativeScene_model(JNIEnv* env, jobject, jlong addr) {
    return guard<jbyteArray>(env, nullptr, [&]() -> jbyteArray {
        const auto& bytes = session(addr).result.splats;
        auto out = env->NewByteArray(jsize(bytes.size()));
        if (out) env->SetByteArrayRegion(out, 0, jsize(bytes.size()), reinterpret_cast<const jbyte*>(bytes.data()));
        return out;
    });
}
