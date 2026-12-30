import type { JobState } from '../types/contracts';

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** ISO-8601 with local timezone offset, e.g. 2026-12-23T14:30:00+08:00 (contract format). */
export function isoWithOffset(date: Date = new Date()): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${formatDate(iso)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

/** Badge-sized byte count for narrow chips: "42M", "1.2G", "860K". */
export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0M';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)}G`;
  if (mb >= 10) return `${Math.round(mb)}M`;
  if (mb >= 1) return `${mb.toFixed(1)}M`;
  return `${Math.max(1, Math.round(bytes / 1024))}K`;
}

export function formatPercent(value: number): string {
  return `${Math.max(0, Math.min(100, value)).toFixed(1)}%`;
}

export function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}

export function formatCoord(v: number): string {
  return (v >= 0 ? '+' : '') + v.toFixed(2);
}

/**
 * Deterministic weighted progress (PRD §2.3): extract 10% + SfM 30% + train 55% + export 5%.
 * Used when the worker's own `progress` is missing; mirrors the locked state machine.
 * Labels are consumer-facing (整理 / 解析 / 生成 / 保存), never engine jargon.
 */
export const STAGE_WEIGHTS: ReadonlyArray<{ state: JobState; label: string; weight: number }> = [
  { state: 'EXTRACTING', label: '整理', weight: 10 },
  { state: 'SFM', label: '解析', weight: 30 },
  { state: 'TRAINING', label: '生成', weight: 55 },
  { state: 'EXPORTING', label: '保存', weight: 5 },
];

export function weightedProgress(state: JobState, stageProgress: number): number {
  if (state === 'COMPLETED') return 100;
  if (state === 'QUEUED' || state === 'FAILED' || state === 'CANCELLED') return 0;
  let acc = 0;
  for (const stage of STAGE_WEIGHTS) {
    if (stage.state === state) {
      const frac = Math.max(0, Math.min(100, stageProgress)) / 100;
      return acc + stage.weight * frac;
    }
    acc += stage.weight;
  }
  return 0;
}

export function defaultCaptureTitle(placeName: string | null, date: Date = new Date()): string {
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  return placeName?.trim() ? `${day} · ${placeName.trim()}`.slice(0, 60) : `${day} ${time}`;
}
