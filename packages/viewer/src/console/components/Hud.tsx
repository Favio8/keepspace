/** Floating frosted HUD pieces for the 3D workspace. 3D 工作区悬浮磨砂控件。 */
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { SpaceDetail } from "../../api/types";
import type { LoadedInfo } from "../../viewer/viewerEngine";
import { engineLabel, formatCount, formatDate, formatPsnr } from "../format";
import { Icon, type IconName } from "./Icon";

export interface SpaceEdit {
  base_revision?: number;
  title?: string;
  locationName?: string;
}

interface HudInfoProps {
  space: SpaceDetail;
  format: string | null;
  /** Render stats of the loaded model (count / load time / sort mode), shown in 技术详情 only. */
  renderInfo?: Pick<LoadedInfo, "count" | "loadMs" | "sortMode"> | null;
  /** null = editing allowed; otherwise the reason shown on the disabled buttons. */
  readOnlyReason: string | null;
  onRename(edit: SpaceEdit): Promise<void>;
  onDelete(purgeOriginal: boolean): Promise<void>;
}

const TITLE_MAX = 60;
const LOCATION_MAX = 120;

export function HudInfo({ space, format, renderInfo, readOnlyReason, onRename, onDelete }: HudInfoProps): JSX.Element {
  const r = space.reconstruction;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(space.title);
  const [loc, setLoc] = useState(space.location?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  /** 技术详情 row (engine / splats / format / PSNR / load stats): closed by default. */
  const [tech, setTech] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const opened = useRef(space);
  const aliveRef = useRef(true);
  const readOnly = readOnlyReason !== null;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Another space (or read-only mode) cancels any half-finished edit / armed delete.
  useLayoutEffect(() => {
    setEditing(false);
    setConfirm(false);
  }, [space.id, readOnly]);
  // Reset before paint. A delayed passive effect used to close technical
  // details when a user opened them immediately after a space was selected.
  useLayoutEffect(() => setTech(false), [space.id]);
  useEffect(() => {
    if (editing) titleInput.current?.select();
  }, [editing]);

  const startEdit = (): void => {
    opened.current = space;
    setTitle(space.title);
    setLoc(space.location?.name ?? "");
    setConfirm(false);
    setEditing(true);
  };
  const valid = title.trim().length > 0 && title.trim().length <= TITLE_MAX;
  const save = async (): Promise<void> => {
    if (!valid || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const delta: SpaceEdit = {base_revision:opened.current.revision};
      if (title.trim() !== opened.current.title) delta.title = title.trim();
      if (loc.trim() !== (opened.current.location?.name ?? "")) delta.locationName = loc.trim();
      if (delta.title !== undefined || delta.locationName !== undefined) await onRename(delta);
      if (aliveRef.current) setEditing(false);
    } catch {
      /* the caller already toasted the reason; keep the form open for another try */
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  };
  const remove = async (purgeOriginal = false): Promise<void> => {
    if (busyRef.current) return;
    if (!confirm) return setConfirm(true);
    busyRef.current = true;
    setBusy(true);
    try {
      if (purgeOriginal && !window.confirm("永久删除当前空间、原片和所有历史版本？此操作无法撤销。")) return;
      await onDelete(purgeOriginal);
    } finally {
      busyRef.current = false;
      if (aliveRef.current) {
        setBusy(false);
        setConfirm(false);
      }
    }
  };

  if (editing) {
    return (
      <form
        class="ks-hud-info ks-glass ks-hud-edit"
        aria-label="编辑空间信息"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setEditing(false);
          }
        }}
      >
        <label class="ks-hud-edit__field">
          <span>标题</span>
          <input ref={titleInput} value={title} maxLength={TITLE_MAX} required onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
        </label>
        <label class="ks-hud-edit__field">
          <span>地点</span>
          <input value={loc} maxLength={LOCATION_MAX} placeholder="可选，例如：东区宿舍 402" onInput={(e) => setLoc((e.target as HTMLInputElement).value)} />
        </label>
        <div class="ks-hud-edit__actions">
          <button type="button" class="ks-hud-chip" onClick={() => setEditing(false)} disabled={busy}>取消</button>
          <button type="submit" class="ks-hud-chip ks-hud-chip--accent" disabled={!valid || busy}>
            <Icon name="check" size={13} />{busy ? "保存中…" : "保存"}
          </button>
        </div>
      </form>
    );
  }

  const psnr = formatPsnr(r.psnr);
  return (
    <div class={`ks-hud-info ks-glass${tech ? " has-tech" : ""}`}>
      <div class="ks-hud-info__head">
        <h2 class="ks-hud-info__title" title={space.title}>{space.title}</h2>
        <div class="ks-hud-info__tools">
          <button
            type="button"
            class={`ks-hud-mini ks-hud-mini--info${tech ? " is-active" : ""}`}
            onClick={() => setTech(!tech)}
            aria-label="技术详情"
            aria-expanded={tech}
            aria-controls="ks-hud-tech"
            title="查看模型技术详情"
          >
            <Icon name="info" size={14} />
          </button>
          <button
            type="button"
            class="ks-hud-mini"
            onClick={startEdit}
            disabled={readOnly || busy}
            aria-label="编辑标题与地点"
            title={readOnlyReason ?? "编辑标题与地点"}
          >
            <Icon name="edit" size={14} />
          </button>
          <button
            type="button"
            class={`ks-hud-mini ks-hud-mini--danger${confirm ? " is-confirm" : ""}`}
            onClick={() => setConfirm(!confirm)}
            disabled={readOnly || busy}
            aria-label={confirm ? "取消删除" : "删除空间"}
            title={readOnlyReason ?? (confirm ? "取消删除" : "选择删除方式")}
          >
            <Icon name="trash" size={14} />
            {confirm && <span>{busy ? "删除中…" : "取消"}</span>}
          </button>
        </div>
      </div>
      {confirm && <div class="ks-delete-options">
        <p>将移除模型、历史版本、锚点和照片。{space.has_raw_video ? "保留的原片可在侧栏恢复生成。" : ""}</p>
        <button type="button" class="ks-hud-chip" disabled={busy} onClick={() => void remove()}>
          {space.has_raw_video ? "删除空间，保留原片" : "确认删除空间"}
        </button>
        {(space.has_raw_video || space.publication === "preview") &&
          <button type="button" class="ks-hud-chip" disabled={busy} onClick={() => void remove(true)}>连同原片永久删除</button>}
      </div>}
      <div class="ks-hud-info__meta">
        <span class="num">{formatDate(space.captured_at)}</span>
        {space.location?.name && (
          <span class="ks-hud-info__loc"><Icon name="location" size={12} />{space.location.name}</span>
        )}
      </div>
      {tech && (
        <dl class="ks-hud-tech" id="ks-hud-tech" aria-label="模型技术详情">
          <div data-k="engine"><dt>生成方式</dt><dd title={r.engine}>{engineLabel(r.engine)}</dd></div>
          <div data-k="splats"><dt>高斯点数</dt><dd class="num">{formatCount(r.splat_count)} splats</dd></div>
          {format && <div data-k="format"><dt>文件格式</dt><dd class="mono">.{format}</dd></div>}
          {psnr && <div data-k="psnr"><dt>重建质量</dt><dd class="num" title={r.engine === "device" ? "手机模型在留出视角的峰值信噪比" : "峰值信噪比，各引擎的评测视角可能不同"}>{psnr}</dd></div>}
          {renderInfo && (
            <div data-k="render"><dt>本次载入</dt><dd class="num">{renderInfo.loadMs} ms · {renderInfo.sortMode === "worker" ? "后台排序 (worker)" : "主线程排序"}</dd></div>
          )}
        </dl>
      )}
    </div>
  );
}

interface HudButtonProps {
  icon: IconName;
  label: string;
  onClick(): void;
  active?: boolean;
  disabled?: boolean;
  title?: string;
  children?: ComponentChildren;
}

export function HudButton({ icon, label, onClick, active, disabled, title, children }: HudButtonProps): JSX.Element {
  return (
    <button
      type="button"
      class={`ks-hud-btn${active ? " is-active" : ""}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
      title={title ?? label}
    >
      {children ?? <Icon name={icon} size={18} />}
    </button>
  );
}

export const EXPOSURE_UI_MIN = 0.8;
export const EXPOSURE_UI_MAX = 1.25;

/**
 * 画面调节: HUD button + small popover with an exposure slider (0.80×–1.25×, default 1.00×).
 * Closes on outside press or Esc; the button glows amber while exposure is not neutral.
 */
export function ExposureControl({ value, onChange }: { value: number; onChange(v: number): void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    // Document (bubble) runs before the workspace's window listener: claim Esc for the popover.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const neutral = Math.abs(value - 1) < 0.005;
  return (
    <div class="ks-exposure-wrap" ref={wrap}>
      <HudButton icon="exposure" label="画面调节 (曝光)" active={!neutral || open} onClick={() => setOpen(!open)} />
      {open && (
        <div class="ks-exposure ks-glass" role="dialog" aria-label="画面调节">
          <div class="ks-exposure__head">
            <span>画面调节</span>
            <b class="num">{value.toFixed(2)}×</b>
          </div>
          <input
            type="range"
            class="ks-exposure__range"
            min={EXPOSURE_UI_MIN}
            max={EXPOSURE_UI_MAX}
            step={0.01}
            value={value}
            aria-label="曝光"
            onInput={(e) => onChange(Number((e.target as HTMLInputElement).value))}
          />
          <div class="ks-exposure__scale num"><span>0.80×</span><span>1.25×</span></div>
          <button type="button" class="ks-exposure__reset" disabled={neutral} onClick={() => onChange(1)}>复位 1.00×</button>
        </div>
      )}
    </div>
  );
}

/** Per-bar [delay, duration] (s): unequal periods keep the bars from pulsing in lockstep. */
const WAVE_BARS: ReadonlyArray<readonly [number, number]> = [[0, 0.82], [0.18, 1.04], [0.07, 0.68], [0.29, 0.94], [0.12, 0.76]];

/** Animated waveform glyph: bars move while ambient audio plays. */
export function Waveform({ playing }: { playing: boolean }): JSX.Element {
  return (
    <span class={`ks-wave${playing ? " is-playing" : ""}`} aria-hidden="true">
      {WAVE_BARS.map(([delay, dur], i) => <i key={i} style={{ animationDelay: `${delay}s`, animationDuration: `${dur}s` }} />)}
    </span>
  );
}

export interface ToolItem {
  key: string;
  icon: IconName;
  label: string;
  active: boolean;
  disabled?: boolean;
  title?: string;
  onClick(): void;
}

export function Toolbar({ items }: { items: ToolItem[] }): JSX.Element {
  return (
    <nav class="ks-toolbar ks-glass" aria-label="查看器工具">
      {items.map((t) => (
        <button
          type="button"
          key={t.key}
          class={`ks-tool${t.active ? " is-active" : ""}`}
          onClick={t.onClick}
          disabled={t.disabled}
          aria-pressed={t.active}
          title={t.title ?? t.label}
        >
          <Icon name={t.icon} size={17} />
          <span class="ks-tool__label">{t.label}</span>
        </button>
      ))}
    </nav>
  );
}
