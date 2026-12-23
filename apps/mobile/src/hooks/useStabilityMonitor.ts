/**
 * Live IMU stability detector for capture (PRD §2.2 "拍摄时手抖/移动过快").
 * Gyroscope rotational speed |ω| (rad/s) and Accelerometer jolt (| |a| - 1g |) are smoothed;
 * "shaky" turns on above ~1.6 rad/s (or a 0.45 g jolt) and off only after it has stayed calm
 * for 450 ms (hysteresis), so the warning never flickers. Purely visual: recording continues.
 *
 * React state changes only when `shaky` flips (no periodic re-render of the camera screen), and
 * devices without a gyroscope are still evaluated from the accelerometer alone.
 */
import { Accelerometer, Gyroscope } from 'expo-sensors';
import { useEffect, useState } from 'react';

export const GYRO_SHAKE_THRESHOLD = 1.6; // rad/s
const GYRO_CALM = 1.1;
const ACCEL_JOLT_G = 0.45;
const INTERVAL_MS = 50;
const CALM_HOLD_MS = 450;

export interface Stability {
  shaky: boolean;
}

export function useStabilityMonitor(active: boolean): Stability {
  const [shakyState, setShaky] = useState(false);

  useEffect(() => {
    if (!active) {
      setShaky(false);
      return;
    }
    let omega = 0;
    let jolt = 0;
    let shaky = false;
    let calmSince = 0;
    const subs: Array<{ remove: () => void }> = [];
    let disposed = false;
    const keep = (s: { remove: () => void }): void => {
      if (disposed) s.remove();
      else subs.push(s);
    };

    const evaluate = (): void => {
      const now = Date.now();
      if (!shaky && (omega > GYRO_SHAKE_THRESHOLD || jolt > ACCEL_JOLT_G)) {
        shaky = true;
        calmSince = 0;
        setShaky(true);
        return;
      }
      if (shaky) {
        const calm = omega < GYRO_CALM && jolt < ACCEL_JOLT_G * 0.6;
        if (!calm) calmSince = 0;
        else if (!calmSince) calmSince = now;
        else if (now - calmSince > CALM_HOLD_MS) {
          shaky = false;
          setShaky(false);
        }
      }
    };

    void (async () => {
      try {
        const hasGyro = await Gyroscope.isAvailableAsync();
        if (hasGyro) {
          Gyroscope.setUpdateInterval(INTERVAL_MS);
          keep(
            Gyroscope.addListener(({ x, y, z }) => {
              const mag = Math.sqrt(x * x + y * y + z * z);
              omega += (mag - omega) * 0.35;
              evaluate();
            }),
          );
        }
        if (await Accelerometer.isAvailableAsync()) {
          Accelerometer.setUpdateInterval(INTERVAL_MS);
          keep(
            Accelerometer.addListener(({ x, y, z }) => {
              // expo-sensors reports acceleration in g, gravity included.
              const dev = Math.abs(Math.sqrt(x * x + y * y + z * z) - 1);
              jolt += (dev - jolt) * 0.3;
              // Without a gyroscope the accelerometer is the only signal: evaluate on its ticks.
              if (!hasGyro) evaluate();
            }),
          );
        }
      } catch {
        // No IMU (emulator): the guide simply never warns.
      }
    })();

    return () => {
      disposed = true;
      subs.forEach((s) => s.remove());
      subs.length = 0;
    };
  }, [active]);

  return { shaky: shakyState };
}
