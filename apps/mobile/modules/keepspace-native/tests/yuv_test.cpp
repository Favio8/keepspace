#include "yuv_convert.h"

#include <cmath>
#include <cstdint>
#include <iostream>
#include <stdexcept>
#include <vector>

using namespace keepspace;

namespace {

void check(bool cond, const char* msg) {
    if (!cond) throw std::runtime_error(msg);
}

int absDiff(int a, int b) { return a > b ? a - b : b - a; }

void testColorMatricesAndInterleaving() {
    // Pure red (255, 0, 0) in BT.709 limited: Y=63, U=102, V=240
    const int w = 96, h = 64;
    std::vector<std::uint8_t> y(w * h, 63);
    // NV12 interleaved UV buffer (pixelStride = 2)
    std::vector<std::uint8_t> uv((w / 2) * (h / 2) * 2);
    for (std::size_t i = 0; i < uv.size(); i += 2) {
        uv[i] = 102;
        uv[i + 1] = 240;
    }
    std::vector<std::uint8_t> rgba(w * h * 4, 0);
    YuvLayout l{0, 0, w, h, 0, true, false, w, 1, w, 2, w, 2};
    check(convertYuv420ToRgba(
        rgba.data(), w, h, w * 4,
        y.data(), std::int64_t(y.size()),
        uv.data(), std::int64_t(uv.size()),
        uv.data() + 1, std::int64_t(uv.size() - 1),
        l
    ), "BT.709 limited NV12 failed");
    check(absDiff(rgba[0], 255) <= 2 && absDiff(rgba[1], 0) <= 2 && absDiff(rgba[2], 0) <= 2 && rgba[3] == 255,
          "BT.709 limited red mismatch");

    // BT.601 full white (Y=255, U=128, V=128) & black (Y=0, U=128, V=128)
    std::fill(y.begin(), y.end(), 255);
    std::vector<std::uint8_t> u((w / 2) * (h / 2), 128);
    std::vector<std::uint8_t> v((w / 2) * (h / 2), 128);
    YuvLayout lFull{0, 0, w, h, 0, false, true, w, 1, w / 2, 1, w / 2, 1};
    check(convertYuv420ToRgba(
        rgba.data(), w, h, w * 4,
        y.data(), std::int64_t(y.size()),
        u.data(), std::int64_t(u.size()),
        v.data(), std::int64_t(v.size()),
        lFull
    ), "BT.601 full white failed");
    check(rgba[0] == 255 && rgba[1] == 255 && rgba[2] == 255 && rgba[3] == 255, "BT.601 full white mismatch");
}

void testRotationsAndCropAndDownscale() {
    // 160x120 coded frame with a 128x96 crop at (16, 12).
    // Fill top-left quadrant of crop with bright (Y=235) and rest dark (Y=16).
    const int fullW = 160, fullH = 120;
    const int cropX = 16, cropY = 12, cw = 128, ch = 96;
    std::vector<std::uint8_t> y(fullW * fullH, 16);
    std::vector<std::uint8_t> u((fullW / 2) * (fullH / 2), 128);
    std::vector<std::uint8_t> v((fullW / 2) * (fullH / 2), 128);
    for (int r = cropY; r < cropY + ch / 2; ++r) {
        for (int c = cropX; c < cropX + cw / 2; ++c) {
            y[r * fullW + c] = 235;
        }
    }

    auto pixelAt = [](const std::vector<std::uint8_t>& buf, int stride, int x, int yPos) {
        return int(buf[yPos * stride + x * 4]);
    };

    // Downscale by 2: unrotated 64x48
    // rotation 0: bright at top-left (8, 6)
    {
        int dw = 64, dh = 48;
        std::vector<std::uint8_t> rgba(dw * dh * 4, 0);
        YuvLayout l{cropX, cropY, cw, ch, 0, false, false, fullW, 1, fullW / 2, 1, fullW / 2, 1};
        check(convertYuv420ToRgba(rgba.data(), dw, dh, dw * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), l), "rot0");
        check(pixelAt(rgba, dw * 4, 8, 6) > 240, "rot0 TL bright");
        check(pixelAt(rgba, dw * 4, 56, 40) < 10, "rot0 BR dark");
    }
    // rotation 90 CW: 48x64, top-left of source moves to top-right (40, 8)
    {
        int dw = 48, dh = 64;
        std::vector<std::uint8_t> rgba(dw * dh * 4, 0);
        YuvLayout l{cropX, cropY, cw, ch, 90, false, false, fullW, 1, fullW / 2, 1, fullW / 2, 1};
        check(convertYuv420ToRgba(rgba.data(), dw, dh, dw * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), l), "rot90");
        check(pixelAt(rgba, dw * 4, 40, 8) > 240, "rot90 TR bright");
        check(pixelAt(rgba, dw * 4, 8, 8) < 10, "rot90 TL dark");
    }
    // rotation 180: 64x48, top-left moves to bottom-right (56, 40)
    {
        int dw = 64, dh = 48;
        std::vector<std::uint8_t> rgba(dw * dh * 4, 0);
        YuvLayout l{cropX, cropY, cw, ch, 180, false, false, fullW, 1, fullW / 2, 1, fullW / 2, 1};
        check(convertYuv420ToRgba(rgba.data(), dw, dh, dw * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), l), "rot180");
        check(pixelAt(rgba, dw * 4, 56, 40) > 240, "rot180 BR bright");
        check(pixelAt(rgba, dw * 4, 8, 6) < 10, "rot180 TL dark");
    }
    // rotation 270 CW: 48x64, top-left moves to bottom-left (8, 56)
    {
        int dw = 48, dh = 64;
        std::vector<std::uint8_t> rgba(dw * dh * 4, 0);
        YuvLayout l{cropX, cropY, cw, ch, 270, false, false, fullW, 1, fullW / 2, 1, fullW / 2, 1};
        check(convertYuv420ToRgba(rgba.data(), dw, dh, dw * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), l), "rot270");
        check(pixelAt(rgba, dw * 4, 8, 56) > 240, "rot270 BL bright");
        check(pixelAt(rgba, dw * 4, 40, 8) < 10, "rot270 TR dark");
    }
}

void testInvalidInputsRejectedSafely() {
    const int w = 64, h = 64;
    std::vector<std::uint8_t> y(w * h, 128);
    std::vector<std::uint8_t> u((w / 2) * (h / 2), 128);
    std::vector<std::uint8_t> v((w / 2) * (h / 2), 128);
    std::vector<std::uint8_t> rgba(w * h * 4, 0);
    YuvLayout ok{0, 0, w, h, 0, false, false, w, 1, w / 2, 1, w / 2, 1};

    // Truncated Y buffer
    check(!convertYuv420ToRgba(rgba.data(), w, h, w * 4, y.data(), std::int64_t(y.size() - 1), u.data(), u.size(), v.data(), v.size(), ok),
          "truncated Y should fail");
    // Truncated V buffer
    check(!convertYuv420ToRgba(rgba.data(), w, h, w * 4, y.data(), y.size(), u.data(), u.size(), v.data(), std::int64_t(v.size() - 1), ok),
          "truncated V should fail");
    // Bad rotation
    auto badRot = ok;
    badRot.rotation = 45;
    check(!convertYuv420ToRgba(rgba.data(), w, h, w * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), badRot),
          "bad rotation should fail");
    // Tiny dst
    check(!convertYuv420ToRgba(rgba.data(), 32, 32, 32 * 4, y.data(), y.size(), u.data(), u.size(), v.data(), v.size(), ok),
          "tiny dst should fail");
}

}  // namespace

int main() {
    testColorMatricesAndInterleaving();
    testRotationsAndCropAndDownscale();
    testInvalidInputsRejectedSafely();
    std::cout << "yuv_test OK\n";
    return 0;
}
