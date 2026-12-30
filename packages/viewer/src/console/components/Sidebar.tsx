/**
 * Left sidebar (280 px, collapsible): wordmark + [演示模式] pill + pairing QR button,
 * computer status (collapsible 技术详情), space list, drag-and-drop upload, live job queue.
 * 左侧栏：品牌 / 配对 / 遥测 → 空间列表 / 上传 → 后台任务。
 */
import type { JSX } from "preact";
import { useRef } from "preact/hooks";
import type { EngineName, JobStatus, PairingInfo, SpaceSummary } from "../../api/types";
import { reconstructionEngines } from "../format";
import type { UploadItem } from "../useUploads";
import type { ConnState } from "../useWorker";
import { Icon } from "./Icon";
import { JobQueue } from "./JobQueue";
import { SpaceList } from "./SpaceList";
import { Telemetry } from "./Telemetry";
import { UploadZone } from "./UploadZone";

export interface SidebarProps {
  collapsed: boolean;
  /** True when expanded as an overlay drawer on narrow viewports (< 1180 px). */
  overlay?: boolean;
  onToggle(): void;
  conn: ConnState;
  demo: boolean;
  mockMode: boolean;
  pairing: PairingInfo | null;
  spaces: SpaceSummary[];
  spacesLoaded: boolean;
  selectedId: string | null;
  jobs: JobStatus[];
  uploads: UploadItem[];
  resolveUrl(path: string | null): string | null;
  onSelect(id: string): void;
  onOpenPairing(): void;
  captures: { capture_id: string; title: string; engine: EngineName; has_preview?:boolean }[];
  engines: EngineName[];
  reviewFolders: string[];
  onPurgeCapture(id:string): void;
  onRetryCapture(id: string, engine: string): void;
  onCancelJob(id: string): Promise<void>;
  onCancelUpload(key: string): void;
  onDismissUpload(key: string): void;
  onPickVideo(file: File): void;
}

export function Sidebar(p: SidebarProps): JSX.Element {
  const online = p.conn === "online";
  const railFile = useRef<HTMLInputElement>(null);
  const disabledReason = p.demo ? "演示模式下无法上传" : "节点离线，无法上传";
  if (p.collapsed) {
    return (
      <aside class="ks-sidebar is-collapsed" aria-label="侧边栏（已收起）">
        <button type="button" class="ks-rail-btn ks-rail-logo" onClick={p.onToggle} aria-label="展开侧边栏" title="展开侧边栏">
          <svg class="ks-mark" width="22" height="22" viewBox="190 190 644 644" aria-hidden="true">
            <path d="M 246.00 305.53 A 8.00 8.00 0 0 1 250.00 298.60 L 388.00 218.93 A 8.00 8.00 0 0 1 400.00 225.86 L 400.00 798.14 A 8.00 8.00 0 0 1 388.00 805.07 L 250.00 725.40 A 8.00 8.00 0 0 1 246.00 718.47 Z" fill="#141416" />
            <path d="M 426.00 419.85 A 8.00 8.00 0 0 1 430.00 412.92 L 766.00 218.93 A 8.00 8.00 0 0 1 778.00 225.86 L 778.00 370.90 A 8.00 8.00 0 0 1 774.00 377.83 L 438.00 571.82 A 8.00 8.00 0 0 1 426.00 564.89 Z" fill="#57534E" />
            <path d="M 433.15 615.80 A 8.00 8.00 0 0 1 433.22 601.86 L 563.65 529.22 A 8.00 8.00 0 0 1 571.54 529.28 L 774.00 646.17 A 8.00 8.00 0 0 1 778.00 653.10 L 778.00 798.24 A 8.00 8.00 0 0 1 766.04 805.20 Z" fill="#E07A12" />
          </svg>
        </button>
        <span class={`ks-dot ks-dot--${online ? "online" : "offline"}`} title={online ? "电脑已就绪" : "电脑离线"} />
        <button type="button" class="ks-rail-btn" onClick={p.onOpenPairing} disabled={!p.pairing} aria-label="配对二维码" title="手机配对与出门远程">
          <Icon name="qr" />
        </button>
        <button
          type="button"
          class="ks-rail-btn"
          onClick={() => railFile.current?.click()}
          disabled={!online}
          aria-label="上传视频"
          title={online ? "上传视频（也可拖入窗口任意位置）" : disabledReason}
        >
          <Icon name="upload" />
        </button>
        <input
          ref={railFile}
          type="file"
          accept="video/*,.mp4,.mov,.m4v"
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            const f = el.files?.[0];
            el.value = "";
            if (f) p.onPickVideo(f);
          }}
        />
        <button type="button" class="ks-rail-btn ks-rail-expand" onClick={p.onToggle} aria-label="展开侧边栏">
          <Icon name="chevronRight" />
        </button>
      </aside>
    );
  }
  return (
    <aside class={`ks-sidebar${p.overlay ? " is-overlay" : ""}`} aria-label="侧边栏">
      <header class="ks-brand">
        <div class="ks-brand__row">
          <h1 class="ks-wordmark">
            Keep<span>Space</span>
          </h1>
          <span class="ks-brand__spacer" />
          <button
            type="button"
            class="ks-iconbtn"
            onClick={p.onOpenPairing}
            disabled={!p.pairing}
            aria-label="配对二维码"
            title={p.pairing ? "手机配对与出门远程" : "节点在线后可配对"}
          >
            <Icon name="qr" />
          </button>
          <button type="button" class="ks-iconbtn" onClick={p.onToggle} aria-label="收起侧边栏" title="收起侧边栏">
            <Icon name="sidebar" />
          </button>
        </div>
        <p class="ks-brand__tagline">
          <span>本地优先的 3D 空间相册</span>
          {p.mockMode && <span class="ks-pill ks-pill--mock" title="电脑端正在使用演示引擎 (MockEngine)，生成的场景只是示例，并非真实重建">演示模式</span>}
          {p.demo && !online && <span class="ks-pill ks-pill--demo" title="电脑未连接，正在浏览内置示例空间">演示</span>}
        </p>
        {p.pairing?.cloud_cleanup_pending && <small role="status">Colab 有活动会话或待确认的释放请求。退出后请核对 GPU 状态。</small>}
        <Telemetry conn={p.conn} info={p.pairing} demo={p.demo} />
      </header>

      <div class="ks-sidebar__scroll">
        <SpaceList
          spaces={p.spaces}
          loaded={p.spacesLoaded}
          offline={!online && !p.demo}
          selectedId={p.selectedId}
          resolveUrl={p.resolveUrl}
          onSelect={p.onSelect}
          onPickVideo={online ? p.onPickVideo : null}
        />
        {p.reviewFolders.length > 0 && <details class="ks-queue ks-recovery">
          <summary>需人工检查 · {p.reviewFolders.length} 个目录</summary>
          <p>这些文件已保留。请先备份，再检查目录及原片。</p>
          {p.reviewFolders.map(path=><code key={path}>{path}</code>)}
        </details>}
        {p.captures.length > 0 && <section class="ks-queue ks-recovery">
          <h3>待恢复原片</h3>
          {p.captures.map(c => <p key={c.capture_id}>
            <strong>{c.title}</strong>
            {reconstructionEngines(c.engine, p.engines).map(engine =>
              <button key={engine} class="ks-link" type="button"
                onClick={() => p.onRetryCapture(c.capture_id, engine)}>
                {engine === "brush" ? "本地重试" : engine === "gsplat" ? "云端重试" : "生成演示"}
              </button>)}
            {!reconstructionEngines(c.engine, p.engines).length && <small>请配置可用的重建引擎后重试</small>}
            {!c.has_preview && <button class="ks-link ks-link--danger" type="button"
              onClick={()=>p.onPurgeCapture(c.capture_id)}>删除原片</button>}
          </p>)}
        </section>}
        <UploadZone disabled={!online} disabledReason={disabledReason} onPick={p.onPickVideo} />
      </div>

      <footer class="ks-sidebar__queue">
        <JobQueue
          jobs={p.jobs}
          uploads={p.uploads}
          onCancelJob={p.onCancelJob}
          onCancelUpload={p.onCancelUpload}
          onDismissUpload={p.onDismissUpload}
          onOpenSpace={p.onSelect}
        />
      </footer>
    </aside>
  );
}
