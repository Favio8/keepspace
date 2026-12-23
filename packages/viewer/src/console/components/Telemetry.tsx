/** Compact node telemetry: online dot, GPU name, CPU / RAM / Disk meters. 节点算力遥测。 */
import type { JSX } from "preact";
import type { PairingInfo } from "../../api/types";
import type { ConnState } from "../useWorker";
import { formatBytes } from "../format";

function Meter({ label, value, detail }: { label: string; value: number; detail?: string }): JSX.Element {
  const v = Math.max(0, Math.min(100, value));
  const tone = v >= 90 ? "error" : v >= 75 ? "warn" : "ok";
  return (
    <div class="ks-meter" title={detail}>
      <span class="ks-meter__label">{label}</span>
      <span class="ks-meter__track">
        <span class={`ks-meter__fill ks-meter__fill--${tone}`} style={{ width: `${v}%` }} />
      </span>
      <span class="ks-meter__value num">{Math.round(v)}%</span>
    </div>
  );
}

const STATUS: Record<ConnState, string> = {
  connecting: "连接中…",
  online: "节点在线",
  offline: "节点离线",
  unauthorized: "等待配对",
};

export function Telemetry({ conn, info, demo }: { conn: ConnState; info: PairingInfo | null; demo: boolean }): JSX.Element {
  const diskUsed = info && info.disk_total_bytes > 0 ? (1 - info.disk_free_bytes / info.disk_total_bytes) * 100 : 0;
  const dot = conn === "online" ? "online" : conn === "connecting" ? "connecting" : conn === "unauthorized" ? "warn" : "offline";
  return (
    <section class="ks-telemetry" aria-label="节点状态">
      <div class="ks-telemetry__head">
        <span class={`ks-dot ks-dot--${dot}`} />
        <span class="ks-telemetry__status">{demo && conn !== "online" ? "离线演示" : STATUS[conn]}</span>
        {info && <span class="ks-telemetry__node" title={info.node_name}>{info.node_name}</span>}
      </div>
      {info && conn === "online" ? (
        <>
          <div class="ks-telemetry__gpu" title={info.gpu_info}>
            <span class="ks-telemetry__engine">{info.engine}</span>
            <span class="ks-telemetry__gpu-name">{info.gpu_info || "Unknown GPU"}</span>
          </div>
          <Meter label="CPU" value={info.cpu_percent} />
          <Meter label="RAM" value={info.memory_percent} />
          <Meter
            label="Disk"
            value={diskUsed}
            detail={`可用 ${formatBytes(info.disk_free_bytes)} / 共 ${formatBytes(info.disk_total_bytes)}`}
          />
        </>
      ) : null}
    </section>
  );
}
