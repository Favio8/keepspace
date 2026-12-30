/** A lightweight inertial hint. Missing sensors never block recording. */
import { Accelerometer, Gyroscope } from 'expo-sensors';
import { useEffect, useState } from 'react';
import { MovementGuide, type Movement } from '../utils/captureGuide';

export { GYRO_SHAKE_THRESHOLD } from '../utils/captureGuide';

export function useStabilityMonitor(active: boolean): { shaky: boolean; movement: Movement } {
  const [movement, setMovement] = useState<Movement>('unknown');

  useEffect(() => {
    if (!active) {
      setMovement('unknown');
      return;
    }
    let previous: Movement = 'unknown';
    const guide = new MovementGuide();
    let disposed = false;
    const subscriptions: Array<{ remove: () => void }> = [];
    for (const sensor of [Gyroscope, Accelerometer]) {
      void sensor.isAvailableAsync().then(hasSensor => {
        if (disposed || !hasSensor) return;
        sensor.setUpdateInterval(50);
        subscriptions.push(sensor.addListener(({ x, y, z }) => {
          if (disposed) return;
          const norm = Math.sqrt(x * x + y * y + z * z);
          const next = guide.observe(performance.now(), sensor === Gyroscope ? norm : null, sensor === Accelerometer ? norm : null);
          if (next !== previous) {
            previous = next;
            setMovement(next);
          }
        }));
      }).catch(() => undefined);
    }
    return () => {
      disposed = true;
      subscriptions.forEach(s => s.remove());
    };
  }, [active]);

  return { shaky: movement === 'shaky', movement };
}
