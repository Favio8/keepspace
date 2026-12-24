/**
 * Human-friendly reading of Worker job status: failure codes -> warm headline + one concrete
 * fixing tip, and live `STEP X/Y ... psnr=Z` training telemetry parsed from `job.log_tail`.
 * Pure functions (no React), so they stay cheap on every 3 s job poll.
 */
import type { JobStatus } from '../types/contracts';

/** What the card offers as the primary recovery action. */
export type RecoveryAction = 'recapture' | 'node' | 'none';

export interface FailureDiagnosis {
  headline: string;
  tip: string;
  action: RecoveryAction;
}

const FAILURES: Record<string, FailureDiagnosis> = {
  ERR_SFM_LOW_REGISTRATION: {
    headline: '画面重叠度不足',
    tip: '建议放慢环绕速度，保持相邻画面充分重合后重拍',
    action: 'recapture',
  },
  ERR_TOO_BLURRY: {
    headline: '画面有些模糊',
    tip: '找光线充足的时段，稳住手机缓慢移动，避免快速甩动后重拍',
    action: 'recapture',
  },
  ERR_ENGINE_BINARY_MISSING: {
    headline: '电脑缺少生成组件',
    tip: '请在电脑上修复 KeepSpace 的生成组件，或拍摄后换用另一种生成方式',
    action: 'node',
  },
  ERR_INSUFFICIENT_STORAGE: {
    headline: '电脑磁盘空间不足',
    tip: '清理电脑磁盘（建议预留 5 GB 以上）后再试',
    action: 'node',
  },
  ERR_INSUFFICIENT_DISK: {
    headline: '电脑磁盘空间不足',
    tip: '清理电脑磁盘（建议预留 5 GB 以上）后再试',
    action: 'node',
  },
  ERR_RECONSTRUCTION_FAILED: {
    headline: '这次生成没能完成',
    tip: '换个光线均匀、细节丰富的角度，绕主体慢慢拍 30–60 秒后重拍',
    action: 'recapture',
  },
  ERR_VIDEO_TOO_LONG: {
    headline: '视频太长了',
    tip: '把环绕拍摄控制在 3 分钟以内，30–60 秒效果最好',
    action: 'recapture',
  },
  ERR_NO_RAW_VIDEO: {
    headline: '电脑上找不到原始视频',
    tip: '原始录像可能已被清理，请重新拍摄这个空间',
    action: 'recapture',
  },
};

const FALLBACK: FailureDiagnosis = {
  headline: '生成未完成',
  tip: '可以重新拍摄，或展开「查看详情」了解原因',
  action: 'recapture',
};

export function diagnoseFailure(job: Pick<JobStatus, 'error_code' | 'error_message'>): FailureDiagnosis {
  const code = job.error_code?.trim().toUpperCase() ?? '';
  return FAILURES[code] ?? FALLBACK;
}

export interface TrainingTelemetry {
  step: number;
  total: number;
  /** Latest reported PSNR in dB, if the engine prints one. */
  psnr: number | null;
}

/** Matches the gsplat (`STEP 4200/10000 splats=… psnr=31.8`) and Brush (`step 1200/5000`) formats. */
const STEP_RE = /\b(?:step|iter(?:ation)?)\s*[:=]?\s*(\d+)\s*\/\s*(\d+)/i;
/** `psnr=31.8`, `psnr: 31.8`, `EVAL_PSNR=27.1`. */
const PSNR_RE = /psnr\s*[:=]\s*(\d+(?:\.\d+)?)/i;

/** Newest step + newest PSNR from the log tail (lines are oldest-first). */
export function parseTrainingTelemetry(lines: readonly string[]): TrainingTelemetry | null {
  let step: number | null = null;
  let total: number | null = null;
  let psnr: number | null = null;
  for (let i = lines.length - 1; i >= 0 && (step === null || psnr === null); i -= 1) {
    const line = lines[i];
    if (step === null) {
      const m = STEP_RE.exec(line);
      if (m) {
        const s = Number(m[1]);
        const t = Number(m[2]);
        if (t > 0 && s >= 0 && s <= t) {
          step = s;
          total = t;
        }
      }
    }
    if (psnr === null) {
      const p = PSNR_RE.exec(line);
      if (p) {
        const v = Number(p[1]);
        if (Number.isFinite(v) && v > 0 && v < 100) psnr = v;
      }
    }
  }
  return step !== null && total !== null ? { step, total, psnr } : null;
}

/** 4200 -> "4,200" without relying on Hermes Intl. */
export function groupThousands(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatTelemetry(t: TrainingTelemetry): { steps: string; psnr: string | null } {
  return {
    steps: `${groupThousands(t.step)}/${groupThousands(t.total)} 步`,
    psnr: t.psnr !== null ? `${t.psnr.toFixed(1)} dB` : null,
  };
}
