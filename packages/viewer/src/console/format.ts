/** Display formatting helpers (dates, sizes, durations). 显示格式化工具。 */
import type { EngineName, Reconstruction } from "../api/types";

const pad = (n: number): string => String(n).padStart(2, "0");

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${formatDate(iso)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** Reconstruction engine labels: short (segmented buttons) and full (hint / tooltip). */
const ENGINE_LABELS: Record<string, { short: string; full: string }> = {
  device: { short: "手机", full: "手机生成" },
  gsplat: { short: "云端加速", full: "云端 GPU 加速（更快 · 细节更细腻）" },
  brush: { short: "电脑本地", full: "电脑本地重建（完全离线）" },
  mock: { short: "演示", full: "演示模式（快速生成示例，不做真实重建）" },
};

export function engineLabel(engine: string, variant: "short" | "full" = "full"): string {
  return ENGINE_LABELS[engine]?.[variant] ?? engine;
}

/**
 * Engines to offer in a visible switcher: the demo `mock` engine is hidden once a real engine
 * exists, except when it is `keep` (the node default / current pick, so nothing switches silently).
 */
export function visibleEngines(engines: readonly EngineName[], keep?: EngineName | null): EngineName[] {
  const real: EngineName[] = engines.filter((e) => e === "brush" || e === "gsplat");
  if (engines.includes("mock") && (real.length === 0 || keep === "mock")) real.push("mock");
  return real;
}

/** A demo may be replayed explicitly, but cannot replace a real reconstruction. */
export function reconstructionEngines(source: Reconstruction["engine"], engines: readonly EngineName[]): EngineName[] {
  return visibleEngines(engines).filter((engine) => engine !== "mock" || source === "mock");
}

/** "PSNR 29.4 dB", or null when the Worker reported no (finite) PSNR. */
export function formatPsnr(psnr: number | null | undefined): string | null {
  return psnr != null && Number.isFinite(psnr) ? `PSNR ${psnr.toFixed(1)} dB` : null;
}

export function formatEta(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return `${Math.round(sec)} 秒`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m < 60) return `${m} 分 ${pad(s)} 秒`;
  return `${Math.floor(m / 60)} 时 ${pad(m % 60)} 分`;
}

export function formatCoord(v: number): string {
  return (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(3);
}

/** ISO-8601 with the local timezone offset, e.g. 2026-12-23T14:30:00+08:00 (CONTRACTS §1.2). */
export function isoWithOffset(date = new Date()): string {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Deterministic warm gradient for spaces without a cover image. */
export function warmGradient(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const hue = 18 + ((h >>> 0) % 26); // amber → terracotta range
  const hue2 = 28 + ((h >>> 8) % 20);
  const angle = 120 + ((h >>> 16) % 90);
  return `linear-gradient(${angle}deg, hsl(${hue} 42% 82%) 0%, hsl(${hue2} 30% 66%) 55%, hsl(${hue} 18% 32%) 100%)`;
}
