import { UPLOAD_LIMITS } from '../types/contracts';

// Container timestamps can run a little beyond CameraX's stop request.
export const CAMERA_STOP_SECONDS = UPLOAD_LIMITS.maxDurationSec - 2;
const MIB = 1024 * 1024;
const DISK_RESERVE = 64 * MIB;
const MAX_RECORD_BYTES = Math.min(0x7fffffff, UPLOAD_LIMITS.maxTotalSize - 4 * MIB);

/** Expo Camera on Android uses a signed Int. Zero means unlimited, so reject low space instead. */
export function recordingBudget(free: number | null): number | null {
  if (free === null || !Number.isFinite(free) || free < 0) return MAX_RECORD_BYTES;
  if (free < DISK_RESERVE + 32 * MIB) return null;
  return Math.min(MAX_RECORD_BYTES, Math.floor(free - DISK_RESERVE));
}

export type Movement = 'unknown' | 'slow' | 'quiet' | 'shaky';
export const GYRO_SHAKE_THRESHOLD = 1.1;
const ACCEL_JOLT_G = 0.35;

/** Guidance only. Inertial sensors cannot measure subject coverage or certify an orbit. */
export class MovementGuide {
  private speed = 0;
  private jolt = 0;
  private quietAt: number | null = null;
  private calmAt: number | null = null;
  private state: Movement = 'unknown';

  observe(time: number, gyro: number | null, accel: number | null): Movement {
    if (gyro !== null && Number.isFinite(gyro)) this.speed += (Math.abs(gyro) - this.speed) * 0.35;
    if (accel !== null && Number.isFinite(accel)) this.jolt += (Math.abs(accel - 1) - this.jolt) * 0.3;
    if (this.speed > GYRO_SHAKE_THRESHOLD || this.jolt > ACCEL_JOLT_G) {
      this.state = 'shaky';
      this.calmAt = this.quietAt = null;
      return this.state;
    }
    if (this.state === 'shaky') {
      if (this.speed > 0.7 || this.jolt > 0.18) this.calmAt = null;
      else this.calmAt ??= time;
      if (this.calmAt === null || time - this.calmAt < 450) return this.state;
    }
    if (this.speed < 0.025 && this.jolt < 0.025) this.quietAt ??= time;
    else this.quietAt = null;
    this.state = this.quietAt !== null && time - this.quietAt >= 2500 ? 'quiet' : 'slow';
    return this.state;
  }
}

export function recordingHint(sec: number, movement: Movement): string {
  if (sec >= CAMERA_STOP_SECONDS - 12) return Math.max(0, CAMERA_STOP_SECONDS - sec) + ' 秒后自动保存';
  if (movement === 'shaky') return '稳住手机，让相邻画面保持重叠';
  if (movement === 'quiet') return '试着向侧面慢移，拍到不同角度';
  if (sec < 8) return '缓慢向侧面移动，别只转动手机';
  if (sec < 20) return '保持距离，相邻画面多留些重叠';
  if (sec < 35) return '换个角度，补拍被遮挡的部分';
  if (sec < 60) return '检查两侧和角落，拍完即可停止';
  return '回到起点附近，点击停止就能保存';
}
