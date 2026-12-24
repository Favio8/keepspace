/**
 * Computer status: one calm row (breathing dot · friendly status · free disk) by default; the row
 * expands a 技术详情 drawer with node name, engine, GPU and the CPU / 内存 / 磁盘 meters.
 * 电脑状态：默认一行简洁状态，点击展开硬件技术详情。
 */
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { PairingInfo } from "../../api/types";
import type { ConnState } from "../useWorker";
import { engineLabel, formatBytes } from "../format";
import { Icon } from "./Icon";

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
  online: "电脑已就绪",
  offline: "电脑离线",
  unauthorized: "等待配对",
};

export function Telemetry({ conn, info, demo }: { conn: ConnState; info: PairingInfo | null; demo: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const diskUsed = info && info.disk_total_bytes > 0 ? (1 - info.disk_free_bytes / info.disk_total_bytes) * 100 : 0;
  const isDemo = demo && conn !== "online";
  const dot = conn === "online" ? "online" : isDemo ? "idle" : conn === "connecting" ? "connecting" : conn === "unauthorized" ? "warn" : "offline";
  const details = info && conn === "online" ? info : null;
  const status = isDemo ? "离线演示" : STATUS[conn];

  const head = (
    <>
      <span class={`ks-dot ks-dot--${dot}`} />
      <span class="ks-telemetry__status">{status}</span>
      {details && (
        <>
          <span class="ks-telemetry__summary num" title={`可用 ${formatBytes(details.disk_free_bytes)} / 共 ${formatBytes(details.disk_total_bytes)}`}>
            剩余 {formatBytes(details.disk_free_bytes)}
          </span>
          <Icon name={open ? "chevronUp" : "chevronDown"} size={14} class="ks-telemetry__chevron" />
        </>
      )}
    </>
  );

  return (
    <section class={`ks-telemetry${open && details ? " is-open" : ""}`} aria-label="电脑状态">
      {details ? (
        <button
          type="button"
          class="ks-telemetry__head ks-telemetry__toggle"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={open ? "收起技术详情" : "展开技术详情"}
          title={open ? "收起技术详情" : "展开技术详情"}
        >
          {head}
        </button>
      ) : (
        <div class="ks-telemetry__head">{head}</div>
      )}
      {details && open && (
        <div class="ks-telemetry__details" aria-label="技术详情">
          <dl class="ks-telemetry__facts">
            <div><dt>电脑名称</dt><dd title={details.node_name}>{details.node_name}</dd></div>
            <div><dt>生成方式</dt><dd class="ks-telemetry__engine" title={details.engine}>{engineLabel(details.engine)}</dd></div>
            <div><dt>显卡</dt><dd class="ks-telemetry__gpu-name" title={details.gpu_info}>{details.gpu_info || "未知显卡"}</dd></div>
          </dl>
          <Meter label="CPU" value={details.cpu_percent} />
          <Meter label="内存" value={details.memory_percent} />
          <Meter
            label="磁盘"
            value={diskUsed}
            detail={`可用 ${formatBytes(details.disk_free_bytes)} / 共 ${formatBytes(details.disk_total_bytes)}`}
          />
        </div>
      )}
    </section>
  );
}
