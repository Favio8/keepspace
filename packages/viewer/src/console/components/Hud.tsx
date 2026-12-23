/** Floating frosted HUD pieces for the 3D workspace. 3D 工作区悬浮磨砂控件。 */
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { SpaceDetail } from "../../api/types";
import { engineLabel, formatCount, formatDate, formatPsnr } from "../format";
import { Icon, type IconName } from "./Icon";

export interface SpaceEdit {
  title: string;
  locationName: string;
}

interface HudInfoProps {
  space: SpaceDetail;
  format: string | null;
  /** null = editing allowed; otherwise the reason shown on the disabled buttons. */
  readOnlyReason: string | null;
  onRename(edit: SpaceEdit): Promise<void>;
  onDelete(): Promise<void>;
}

const TITLE_MAX = 60;
const LOCATION_MAX = 120;

export function HudInfo({ space, format, readOnlyReason, onRename, onDelete }: HudInfoProps): JSX.Element {
  const r = space.reconstruction;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(space.title);
  const [loc, setLoc] = useState(space.location?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const readOnly = readOnlyReason !== null;

  // Another space (or read-only mode) cancels any half-finished edit / armed delete.
  useEffect(() => {
    setEditing(false);
    setConfirm(false);
  }, [space.id, readOnly]);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 3500);
    return () => window.clearTimeout(t);
  }, [confirm]);
  useEffect(() => {
    if (editing) titleInput.current?.select();
  }, [editing]);

  const startEdit = (): void => {
    setTitle(space.title);
    setLoc(space.location?.name ?? "");
    setConfirm(false);
    setEditing(true);
  };
  const valid = title.trim().length > 0 && title.trim().length <= TITLE_MAX;
  const save = async (): Promise<void> => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      await onRename({ title: title.trim(), locationName: loc.trim() });
      setEditing(false);
    } catch {
      /* the caller already toasted the reason; keep the form open for another try */
    } finally {
      setBusy(false);
    }
  };
  const remove = async (): Promise<void> => {
    if (!confirm) return setConfirm(true);
    setBusy(true);
    try {
      await onDelete();
    } finally {
      setBusy(false);
      setConfirm(false);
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

  return (
    <div class="ks-hud-info ks-glass">
      <div class="ks-hud-info__head">
        <h2 class="ks-hud-info__title" title={space.title}>{space.title}</h2>
        <div class="ks-hud-info__tools">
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
            onClick={() => void remove()}
            disabled={readOnly || busy}
            aria-label={confirm ? "确认永久删除此空间" : "删除空间"}
            title={readOnlyReason ?? (confirm ? "再次点击将永久删除整个空间档案" : "删除空间")}
          >
            <Icon name="trash" size={14} />
            {confirm && <span>{busy ? "删除中…" : "确认删除？"}</span>}
          </button>
        </div>
      </div>
      <div class="ks-hud-info__meta">
        <span class="num">{formatDate(space.captured_at)}</span>
        {space.location?.name && (
          <span class="ks-hud-info__loc"><Icon name="location" size={12} />{space.location.name}</span>
        )}
      </div>
      <div class="ks-hud-info__badges">
        <span class="ks-badge num">{formatCount(r.splat_count)} splats</span>
        <span class={`ks-badge ks-badge--engine${r.engine === "mock" ? " is-mock" : ""}`} title={engineLabel(r.engine)}>{r.engine}</span>
        {format && <span class="ks-badge mono">.{format}</span>}
        {formatPsnr(r.psnr) && <span class="ks-badge num ks-badge--psnr" title="训练视角重建质量 (峰值信噪比)">{formatPsnr(r.psnr)}</span>}
      </div>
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
  sub: string;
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
          title={t.title ?? `${t.label} (${t.sub})`}
        >
          <Icon name={t.icon} size={17} />
          <span class="ks-tool__label">{t.label}</span>
          <span class="ks-tool__sub">{t.sub}</span>
        </button>
      ))}
    </nav>
  );
}
