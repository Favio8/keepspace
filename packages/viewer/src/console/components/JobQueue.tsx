/**
 * Live background job queue: deterministic staged progress (10% 整理 / 30% 解析 / 55% 生成 /
 * 5% 保存), ETA and cancel (DELETE /api/jobs/{id}). The card face stays plain-language (state,
 * ETA, a recovery hint on failures); engine · preset, the live `STEP x/y · PSNR` chip parsed from
 * the log tail, the raw error code / message and the log tail live in the 技术详情 drawer.
 * Active uploads are listed on top with their own chunk progress. With nothing running the
 * panel folds into a 38 px summary bar (click to expand) so the space list keeps the height.
 * 后台任务队列：分阶段确定性进度条，拒绝假加载圈。
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ACTIVE_JOB_STATES, type JobStatus } from "../../api/types";
import { engineLabel, formatBytes, formatEta } from "../format";
import type { UploadItem } from "../useUploads";
import { Icon } from "./Icon";

const STAGES = [
  { key: "EXTRACTING", label: "整理", from: 0, to: 10 },
  { key: "SFM", label: "解析", from: 10, to: 40 },
  { key: "TRAINING", label: "生成", from: 40, to: 95 },
  { key: "EXPORTING", label: "保存", from: 95, to: 100 },
] as const;

const STATE_LABEL: Record<JobStatus["status"], string> = {
  QUEUED: "排队等待中",
  EXTRACTING: "整理画面",
  SFM: "解析空间结构",
  TRAINING: "生成 3D 场景",
  EXPORTING: "打包保存",
  COMPLETED: "已完成",
  FAILED: "生成失败",
  CANCELLED: "已取消",
};

/** Plain-language recovery hints for the job-state error codes in docs/CONTRACTS.md. */
export const JOB_ERROR_HINTS: Record<string, string> = {
  ERR_SFM_LOW_REGISTRATION: "空间结构解析失败：相邻画面重叠不足。请放慢移动速度，绕主体完整环拍一圈，保持相邻画面约 60% 以上重叠后重新拍摄。",
  ERR_TOO_BLURRY: "清晰画面不足 20 帧：光线偏暗或运动模糊。请在光线充足处拍摄，手持更平稳（可开启防抖），然后重新上传。",
  ERR_RECONSTRUCTION_FAILED: "生成过程意外中断。可点击底部「重新生成」换一种生成方式或较低画质重试；展开「技术详情」可查看具体原因。",
  ERR_ENGINE_BINARY_MISSING: "节点缺少 ffmpeg / COLMAP / Brush 等依赖程序。请在电脑端安装后重启，或点击底部「重新生成」换一种可用的生成方式。",
};

export interface TrainingTelemetry {
  step: number | null;
  total: number | null;
  psnr: number | null;
}

const STEP_RE = /\bstep\s*[:#]?\s*(\d[\d,]*)\s*\/\s*(\d[\d,]*)/i;
const PSNR_RE = /\bpsnr\s*[=:]\s*(-?\d+(?:\.\d+)?)/i;
const EVAL_PSNR_RE = /\bEVAL_PSNR\s*[=:]\s*(\d+(?:\.\d+)?)/i;

/**
 * Latest training progress from the log tail: the newest `STEP x/y … psnr=z` line, with a newer
 * `EVAL_PSNR=z` (held-out evaluation) taking precedence over the per-step PSNR.
 */
export function parseTrainingTelemetry(lines: readonly string[]): TrainingTelemetry | null {
  let stepAt = -1;
  let evalAt = -1;
  let step: RegExpExecArray | null = null;
  let evalPsnr: number | null = null;
  for (let i = lines.length - 1; i >= 0 && (stepAt < 0 || evalAt < 0); i--) {
    const line = lines[i] ?? "";
    if (evalAt < 0) {
      const m = EVAL_PSNR_RE.exec(line);
      if (m) {
        evalAt = i;
        evalPsnr = Number(m[1]);
      }
    }
    if (stepAt < 0) {
      const m = STEP_RE.exec(line);
      if (m) {
        stepAt = i;
        step = m;
      }
    }
  }
  const num = (s: string | undefined): number | null => {
    const v = Number((s ?? "").replace(/,/g, ""));
    return Number.isFinite(v) ? v : null;
  };
  const stepPsnr = stepAt >= 0 ? num(PSNR_RE.exec(lines[stepAt] ?? "")?.[1]) : null;
  const psnr = evalPsnr !== null && evalAt >= stepAt ? evalPsnr : stepPsnr ?? evalPsnr;
  const total = step ? num(step[2]) : null;
  if (!step && psnr === null) return null;
  return { step: step ? num(step[1]) : null, total: total && total > 0 ? total : null, psnr: psnr !== null && psnr > 0 && psnr < 100 ? psnr : null };
}

/** `4,200 / 10,000 步 · PSNR 31.8 dB` (either half may be missing). */
export function formatTelemetry(t: TrainingTelemetry): string | null {
  const parts: string[] = [];
  if (t.step !== null) parts.push(t.total !== null ? `${t.step.toLocaleString("en-US")} / ${t.total.toLocaleString("en-US")} 步` : `${t.step.toLocaleString("en-US")} 步`);
  if (t.psnr !== null) parts.push(`PSNR ${t.psnr.toFixed(1)} dB`);
  return parts.length ? parts.join(" · ") : null;
}

const TELEMETRY_STATES: readonly JobStatus["status"][] = ["TRAINING", "EXPORTING", "COMPLETED"];

function StagedBar({ progress, status }: { progress: number; status: JobStatus["status"] }): JSX.Element {
  const p = status === "COMPLETED" ? 100 : Math.max(0, Math.min(100, progress));
  return (
    <div class={`ks-staged ks-staged--${status.toLowerCase()}`} role="progressbar" aria-valuenow={Math.round(p)} aria-valuemin={0} aria-valuemax={100}>
      {STAGES.map((s) => {
        const fill = Math.max(0, Math.min(1, (p - s.from) / (s.to - s.from)));
        const current = status === s.key;
        return (
          <div key={s.key} class={`ks-staged__seg${current ? " is-current" : ""}`} style={{ flexGrow: s.to - s.from }} title={`${s.label} ${s.to - s.from}%`}>
            <span style={{ transform: `scaleX(${fill})` }} />
          </div>
        );
      })}
    </div>
  );
}

function JobCard({ job, onCancel, onOpen }: { job: JobStatus; onCancel(id: string): Promise<void>; onOpen(spaceId: string): void }): JSX.Element {
  const [details, setDetails] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const wasOpenRef = useRef(false);
  const pinnedRef = useRef(true);
  const active = ACTIVE_JOB_STATES.includes(job.status);
  const telemetry = TELEMETRY_STATES.includes(job.status) ? formatTelemetry(parseTrainingTelemetry(job.log_tail) ?? { step: null, total: null, psnr: null }) : null;
  const hint = job.status === "FAILED" ? (job.error_code && JOB_ERROR_HINTS[job.error_code]) || "任务未能完成，可展开「技术详情」查看具体原因。" : null;
  const rawError = job.status === "FAILED" && (job.error_code || job.error_message);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 3500);
    return () => window.clearTimeout(t);
  }, [confirm]);

  useEffect(() => {
    if (!details) {
      wasOpenRef.current = false;
      pinnedRef.current = true;
      return;
    }
    const el = logRef.current;
    if (!el) return;
    if (!wasOpenRef.current || pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    wasOpenRef.current = true;
  }, [details, job.log_tail]);

  return (
    <article class={`ks-job ks-job--${job.status.toLowerCase()}`}>
      <header class="ks-job__head">
        <span class="ks-job__title" title={job.title}>{job.title}</span>
        <span class="ks-job__pct num">{Math.round(job.status === "COMPLETED" ? 100 : job.progress)}%</span>
      </header>
      <StagedBar progress={job.progress} status={job.status} />
      <div class="ks-job__meta">
        <span class={`ks-job__state ks-job__state--${job.status.toLowerCase()}`} title={job.stage_label || undefined}>{STATE_LABEL[job.status] ?? job.stage_label}</span>
        {active && job.eta_sec !== null && <span class="num">剩余 {formatEta(job.eta_sec)}</span>}
      </div>
      {hint && (
        <p class="ks-job__hint"><Icon name="alert" size={13} /><span>{hint}</span></p>
      )}
      <div class="ks-job__actions">
        <button type="button" class="ks-link ks-job__details-toggle" onClick={() => setDetails(!details)} aria-expanded={details}>
          <Icon name={details ? "chevronUp" : "chevronDown"} size={13} />技术详情
        </button>
        {job.status === "COMPLETED" && (
          <button type="button" class="ks-link ks-link--accent" onClick={() => onOpen(job.space_id)}>打开空间</button>
        )}
        {active && (
          <button
            type="button"
            class={`ks-link ks-link--danger${confirm ? " is-confirm" : ""}`}
            disabled={busy}
            onClick={async () => {
              if (busyRef.current) return;
              if (!confirm) return setConfirm(true);
              busyRef.current = true;
              setBusy(true);
              try {
                await onCancel(job.job_id);
              } finally {
                busyRef.current = false;
                if (aliveRef.current) {
                  setBusy(false);
                  setConfirm(false);
                }
              }
            }}
          >
            {confirm ? "确认终止？" : "取消"}
          </button>
        )}
      </div>
      {details && (
        <div class="ks-job__details">
          <div class="ks-job__facts">
            <span title={engineLabel(job.engine)}>{engineLabel(job.engine, "short")}</span>
            <span class="ks-job__engine mono">{job.engine}·{job.preset}</span>
            {job.stage_label && <span>{job.stage_label}</span>}
          </div>
          {telemetry && (
            <div class="ks-job__telemetry">
              <span class={`ks-job__chip${job.status === "TRAINING" ? " is-live" : ""}`} title="训练步数 · 峰值信噪比 (越高越清晰)">{telemetry}</span>
            </div>
          )}
          {rawError && (
            <p class="ks-job__error"><b class="mono">{job.error_code}</b> {job.error_message}</p>
          )}
          <pre
            class="ks-job__log mono"
            ref={logRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
            }}
          >{job.log_tail.length ? job.log_tail.join("\n") : "（暂无日志）"}</pre>
        </div>
      )}
    </article>
  );
}

function UploadCard({ item, onCancel, onDismiss }: { item: UploadItem; onCancel(): void; onDismiss(): void }): JSX.Element {
  const p = item.progress;
  const pct = p.totalBytes > 0 ? (p.sentBytes / p.totalBytes) * 100 : 0;
  const label: Record<typeof p.phase, string> = {
    preparing: "准备上传…",
    uploading: p.resumed ? "断点续传中" : "上传中",
    paused: "已暂停（等待网络）",
    finalizing: "正在校验",
    done: "上传完成",
    error: "上传失败",
    cancelled: "已取消",
  };
  return (
    <article class={`ks-job ks-job--upload ks-job--${p.phase}`}>
      <header class="ks-job__head">
        <span class="ks-job__title" title={item.filename}>{item.title}</span>
        <span class="ks-job__pct num">{Math.round(pct)}%</span>
      </header>
      <div class="ks-bar"><span style={{ transform: `scaleX(${pct / 100})` }} /></div>
      <div class="ks-job__meta">
        <span class={`ks-job__state ks-job__state--${p.phase}`}>{label[p.phase]}</span>
        <span class="num">{formatBytes(p.sentBytes)} / {formatBytes(p.totalBytes)}</span>
      </div>
      {p.phase === "error" && <p class="ks-job__error">{p.message}</p>}
      <div class="ks-job__actions">
        {(p.phase === "uploading" || p.phase === "paused" || p.phase === "preparing") && (
          <button type="button" class="ks-link ks-link--danger" onClick={onCancel}>取消上传</button>
        )}
        {p.phase === "error" && <button type="button" class="ks-link" onClick={onDismiss}>移除</button>}
      </div>
    </article>
  );
}

interface Props {
  jobs: JobStatus[];
  uploads: UploadItem[];
  onCancelJob(id: string): Promise<void>;
  onCancelUpload(key: string): void;
  onDismissUpload(key: string): void;
  onOpenSpace(id: string): void;
}

const HISTORY_COLLAPSED = 2;
const HISTORY_EXPANDED = 8;

export function JobQueue({ jobs, uploads, onCancelJob, onCancelUpload, onDismissUpload, onOpenSpace }: Props): JSX.Element {
  const [showDone, setShowDone] = useState(false);
  const [open, setOpen] = useState(false);
  const active = jobs.filter((j) => ACTIVE_JOB_STATES.includes(j.status));
  const finished = jobs.filter((j) => !ACTIVE_JOB_STATES.includes(j.status));
  const recent = finished.slice(0, showDone ? HISTORY_EXPANDED : HISTORY_COLLAPSED);
  // "查看更多" reveals exactly this many additional cards (the list is capped at 8).
  const moreCount = Math.min(finished.length, HISTORY_EXPANDED) - HISTORY_COLLAPSED;
  const running = active.length + uploads.length;
  const idle = running === 0;
  // Once something ran, stay expanded afterwards so its result ("打开空间" / error) stays visible
  // until the user folds the panel again.
  const busy = running > 0;
  useEffect(() => {
    if (busy) setOpen(true);
  }, [busy]);

  if (idle && !open) {
    return (
      <section class="ks-queue is-folded" aria-label="后台任务">
        <button type="button" class="ks-queue__summary" onClick={() => setOpen(true)} aria-expanded={false}>
          <h3>后台任务</h3>
          <span class="ks-queue__summary-text">{finished.length > 0 ? `空闲 · ${finished.length} 条历史` : "空闲"}</span>
          <Icon name="chevronUp" size={14} />
        </button>
      </section>
    );
  }

  return (
    <section class="ks-queue" aria-label="后台任务">
      <div class="ks-section-head">
        <h3>后台任务</h3>
        {running > 0 && <span class="ks-section-count ks-section-count--live num">{running}</span>}
        {idle && (
          <button type="button" class="ks-link ks-queue__fold" onClick={() => setOpen(false)} aria-expanded={true}>
            收起<Icon name="chevronDown" size={13} />
          </button>
        )}
      </div>
      <div class="ks-queue__list">
        {uploads.map((u) => (
          <UploadCard key={u.key} item={u} onCancel={() => onCancelUpload(u.key)} onDismiss={() => onDismissUpload(u.key)} />
        ))}
        {active.map((j) => <JobCard key={j.job_id} job={j} onCancel={onCancelJob} onOpen={onOpenSpace} />)}
        {idle && finished.length === 0 && <p class="ks-empty-note">没有正在运行的重建任务</p>}
        {recent.map((j) => <JobCard key={j.job_id} job={j} onCancel={onCancelJob} onOpen={onOpenSpace} />)}
        {moreCount > 0 && (
          <button type="button" class="ks-link ks-queue__more" onClick={() => setShowDone(!showDone)}>
            {showDone ? "收起历史" : `查看更多历史（${moreCount}）`}
          </button>
        )}
      </div>
    </section>
  );
}
