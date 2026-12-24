/**
 * Lightweight external store for volatile Worker hardware telemetry (CPU / RAM / disk).
 * Isolating 8 s telemetry updates here lets Telemetry re-render on its own while App,
 * Sidebar, SpaceList, Workspace, Hud and PairingModal stay completely idle (zero re-renders).
 * 轻量遥测状态存储：隔离每 8 秒变化的硬件指标，避免整棵控制台组件树重渲染。
 */
import { useEffect, useState } from "preact/hooks";

export interface TelemetrySnapshot {
  cpu_percent: number;
  memory_percent: number;
  disk_free_bytes: number;
  disk_total_bytes: number;
}

let current: TelemetrySnapshot | null = null;
const listeners = new Set<(snap: TelemetrySnapshot | null) => void>();

function equal(a: TelemetrySnapshot | null, b: TelemetrySnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cpu_percent === b.cpu_percent
    && a.memory_percent === b.memory_percent
    && a.disk_free_bytes === b.disk_free_bytes
    && a.disk_total_bytes === b.disk_total_bytes
  );
}

export function getTelemetry(): TelemetrySnapshot | null {
  return current;
}

export function setTelemetry(next: TelemetrySnapshot | null): void {
  if (equal(current, next)) return;
  current = next;
  for (const listener of listeners) listener(current);
}

export function useTelemetry(): TelemetrySnapshot | null {
  const [snap, setSnap] = useState<TelemetrySnapshot | null>(current);
  useEffect(() => {
    listeners.add(setSnap);
    setSnap(current);
    return () => {
      listeners.delete(setSnap);
    };
  }, []);
  return snap;
}
