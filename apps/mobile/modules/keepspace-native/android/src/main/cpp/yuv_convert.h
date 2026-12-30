#pragma once

#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

#include <algorithm>
#include <cstdint>

namespace keepspace {

struct YuvLayout {
    int cropX = 0;
    int cropY = 0;
    int width = 0;
    int height = 0;
    int rotation = 0;
    bool bt709 = false;
    bool fullRange = false;
    int yRowStride = 0;
    int yPixelStride = 0;
    int uRowStride = 0;
    int uPixelStride = 0;
    int vRowStride = 0;
    int vPixelStride = 0;
};

inline cv::Mat resamplePlane(
    const std::uint8_t* ptr,
    int rowStride,
    int pixelStride,
    int x0,
    int y0,
    int pw,
    int ph,
    int sw,
    int sh
) {
    cv::Mat src;
    if (pixelStride == 1) {
        src = cv::Mat(
            ph,
            pw,
            CV_8UC1,
            const_cast<std::uint8_t*>(ptr + std::int64_t(y0) * rowStride + x0),
            std::size_t(rowStride)
        );
    } else {
        src.create(ph, pw, CV_8UC1);
        for (int r = 0; r < ph; ++r) {
            const auto* row = ptr + std::int64_t(y0 + r) * rowStride + std::int64_t(x0) * pixelStride;
            auto* out = src.ptr<std::uint8_t>(r);
            for (int c = 0; c < pw; ++c) {
                out[c] = row[std::int64_t(c) * pixelStride];
            }
        }
    }
    if (pw == sw && ph == sh) {
        return src;
    }
    cv::Mat dst;
    const int interp = (sw < pw || sh < ph) ? cv::INTER_AREA : cv::INTER_LINEAR;
    cv::resize(src, dst, cv::Size(sw, sh), 0, 0, interp);
    return dst;
}

inline bool convertYuv420ToRgba(
    std::uint8_t* dstData,
    int dstW,
    int dstH,
    int dstStride,
    const std::uint8_t* yPtr,
    std::int64_t ySize,
    const std::uint8_t* uPtr,
    std::int64_t uSize,
    const std::uint8_t* vPtr,
    std::int64_t vSize,
    const YuvLayout& l
) {
    if (!dstData || !yPtr || !uPtr || !vPtr) return false;
    if (l.cropX < 0 || l.cropY < 0 || l.width < 48 || l.height < 48 || l.width > 4096 || l.height > 4096) return false;
    if (std::int64_t(l.width) * l.height > 8900000) return false;
    if (l.rotation != 0 && l.rotation != 90 && l.rotation != 180 && l.rotation != 270) return false;
    if (dstW < 48 || dstH < 48 || dstW > 1024 || dstH > 1024 || dstStride < dstW * 4) return false;
    if (l.yRowStride <= 0 || l.yPixelStride < 1 || l.uRowStride <= 0 || l.uPixelStride < 1 ||
        l.vRowStride <= 0 || l.vPixelStride < 1) {
        return false;
    }

    const int sw = (l.rotation % 180 == 0) ? dstW : dstH;
    const int sh = (l.rotation % 180 == 0) ? dstH : dstW;

    const std::int64_t yMax = std::int64_t(l.cropY + l.height - 1) * l.yRowStride +
                              std::int64_t(l.cropX + l.width - 1) * l.yPixelStride;
    if (yMax < 0 || yMax >= ySize) return false;

    const int cx0 = l.cropX >> 1;
    const int cy0 = l.cropY >> 1;
    const int cx1 = (l.cropX + l.width - 1) >> 1;
    const int cy1 = (l.cropY + l.height - 1) >> 1;
    const int cw = cx1 - cx0 + 1;
    const int ch = cy1 - cy0 + 1;
    if (cw <= 0 || ch <= 0) return false;

    const std::int64_t uMax = std::int64_t(cy1) * l.uRowStride + std::int64_t(cx1) * l.uPixelStride;
    const std::int64_t vMax = std::int64_t(cy1) * l.vRowStride + std::int64_t(cx1) * l.vPixelStride;
    if (uMax < 0 || uMax >= uSize || vMax < 0 || vMax >= vSize) return false;

    const cv::Mat ySmall = resamplePlane(yPtr, l.yRowStride, l.yPixelStride, l.cropX, l.cropY, l.width, l.height, sw, sh);
    const cv::Mat uSmall = resamplePlane(uPtr, l.uRowStride, l.uPixelStride, cx0, cy0, cw, ch, sw, sh);
    const cv::Mat vSmall = resamplePlane(vPtr, l.vRowStride, l.vPixelStride, cx0, cy0, cw, ch, sw, sh);

    const int yOff = l.fullRange ? 0 : 16;
    const int cY = l.fullRange ? 16384 : 19077;
    const int cRv = l.bt709 ? (l.fullRange ? 25802 : 29372) : (l.fullRange ? 22970 : 26149);
    const int cGu = l.bt709 ? (l.fullRange ? -3069 : -3494) : (l.fullRange ? -5638 : -6419);
    const int cGv = l.bt709 ? (l.fullRange ? -7670 : -8731) : (l.fullRange ? -11700 : -13320);
    const int cBu = l.bt709 ? (l.fullRange ? 30402 : 34610) : (l.fullRange ? 29032 : 33050);

    for (int sy = 0; sy < sh; ++sy) {
        const auto* yRow = ySmall.ptr<std::uint8_t>(sy);
        const auto* uRow = uSmall.ptr<std::uint8_t>(sy);
        const auto* vRow = vSmall.ptr<std::uint8_t>(sy);
        for (int sx = 0; sx < sw; ++sx) {
            const int yv = cY * (int(yRow[sx]) - yOff) + 8192;
            const int cb = int(uRow[sx]) - 128;
            const int cr = int(vRow[sx]) - 128;
            const int r = std::clamp((yv + cRv * cr) >> 14, 0, 255);
            const int g = std::clamp((yv + cGu * cb + cGv * cr) >> 14, 0, 255);
            const int b = std::clamp((yv + cBu * cb) >> 14, 0, 255);

            int dx = sx;
            int dy = sy;
            if (l.rotation == 90) {
                dx = sh - 1 - sy;
                dy = sx;
            } else if (l.rotation == 180) {
                dx = sw - 1 - sx;
                dy = sh - 1 - sy;
            } else if (l.rotation == 270) {
                dx = sy;
                dy = sw - 1 - sx;
            }
            auto* px = dstData + std::int64_t(dy) * dstStride + std::int64_t(dx) * 4;
            px[0] = std::uint8_t(r);
            px[1] = std::uint8_t(g);
            px[2] = std::uint8_t(b);
            px[3] = 255;
        }
    }
    return true;
}

}  // namespace keepspace
