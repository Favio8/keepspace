/**
 * One shared Gyroscope subscription for gallery micro-parallax.
 * Rotation rate (rad/s) is integrated into a leaky offset that springs back to center,
 * then low-pass filtered and clamped to ±maxOffset px, so cards drift subtly and settle.
 * Returns a stable Animated.ValueXY; when disabled it eases back to 0 (native driver) and the
 * sensor is released. A stationary deadband stops all updates once the phone lies still, so a
 * resting phone does not push 30 transform updates per second to every card.
 */
import { Gyroscope } from 'expo-sensors';
import { useEffect, useRef } from 'react';
import { Animated, AppState } from 'react-native';

const INTERVAL_MS = 50;
const GAIN = 9; // px per rad of accumulated rotation
const LEAK = 0.9; // per-sample decay toward center
const SMOOTH = 0.25; // low-pass factor
/** |ω| below this (rad/s) on both axes counts as "not rotating" (sensor noise floor). */
const DEADBAND = 0.05;
/** Output changes smaller than this (px) are not worth a frame. */
const MIN_STEP_PX = 0.25;

export function useGyroTilt(enabled: boolean, maxOffset = 6, paused = false): Animated.ValueXY {
  const tilt = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;

  useEffect(() => {
    let sub: { remove: () => void } | null = null;
    let cancelled = false;
    let starting = false;
    let accX = 0;
    let accY = 0;
    let outX = 0;
    let outY = 0;
    let lastX = 0;
    let lastY = 0;
    const clamp = (v: number): number => Math.max(-maxOffset, Math.min(maxOffset, v));

    const start = async (): Promise<void> => {
      if (starting || sub) return;
      starting = true;
      tilt.stopAnimation();
      try {
        if (!(await Gyroscope.isAvailableAsync()) || cancelled) return;
        Gyroscope.setUpdateInterval(INTERVAL_MS);
        sub = Gyroscope.addListener(({ x, y }) => {
          const still = Math.abs(x) < DEADBAND && Math.abs(y) < DEADBAND;
          const rx = still ? 0 : x;
          const ry = still ? 0 : y;
          const dt = INTERVAL_MS / 1000;
          // Rotating around the device Y axis shifts content horizontally, X axis vertically.
          accX = clamp(accX * LEAK + ry * dt * GAIN * 10);
          accY = clamp(accY * LEAK + rx * dt * GAIN * 10);
          outX += (accX - outX) * SMOOTH;
          outY += (accY - outY) * SMOOTH;
          if (still && Math.abs(outX) < MIN_STEP_PX && Math.abs(outY) < MIN_STEP_PX) {
            // Settled at center: snap once, then stay silent until the phone moves again.
            outX = 0;
            outY = 0;
          }
          if (Math.abs(outX - lastX) < MIN_STEP_PX && Math.abs(outY - lastY) < MIN_STEP_PX) return;
          lastX = outX;
          lastY = outY;
          tilt.setValue({ x: outX, y: outY });
        });
      } catch {
        // Sensor unavailable (emulator): parallax is decorative, stay still.
      } finally {
        starting = false;
      }
    };
    const stop = (): void => {
      sub?.remove();
      sub = null;
    };

    if (enabled && !paused) {
      void start();
    } else if (!enabled) {
      Animated.spring(tilt, { toValue: { x: 0, y: 0 }, useNativeDriver: true }).start();
    }
    const appSub = AppState.addEventListener('change', (s) => {
      if (!enabled || paused) return;
      if (s === 'active') {
        if (!sub) void start();
      } else stop();
    });
    return () => {
      cancelled = true;
      stop();
      appSub.remove();
    };
  }, [enabled, maxOffset, paused, tilt]);

  return tilt;
}
