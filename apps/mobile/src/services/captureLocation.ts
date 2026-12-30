import * as Location from 'expo-location';

const MAX_AGE_MS = 60_000;
const MAX_RADIUS_M = 150;

export function recentPosition(fix: Location.LocationObject | null, now = Date.now()): { lat: number; lng: number } | null {
  if (!fix || !Number.isFinite(fix.timestamp) || fix.timestamp > now + 5000 || now - fix.timestamp > MAX_AGE_MS) return null;
  const { latitude, longitude, accuracy } = fix.coords;
  if (accuracy === null || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > MAX_RADIUS_M ||
      !Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
  return { lat: Math.round(latitude * 1e6) / 1e6, lng: Math.round(longitude * 1e6) / 1e6 };
}

/** Explicitly store the user's position *now*, never a stale location from another trip. */
export async function currentCapturePosition(): Promise<{ lat: number; lng: number }> {
  if (!(await Location.hasServicesEnabledAsync())) throw new Error('请先打开系统定位，或直接填写地点名称');
  if ((await Location.requestForegroundPermissionsAsync()).status !== 'granted') {
    throw new Error('未授权定位，可直接填写地点名称');
  }
  const last = await Location.getLastKnownPositionAsync({
    maxAge: MAX_AGE_MS, requiredAccuracy: MAX_RADIUS_M,
  }).catch(() => null);
  const cached = recentPosition(last);
  if (cached) return cached;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const next = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }).catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 7000); }),
    ]);
    const coords = recentPosition(next);
    if (!coords) throw new Error('当前定位精度不足，请改用地点名称或稍后重试');
    return coords;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
