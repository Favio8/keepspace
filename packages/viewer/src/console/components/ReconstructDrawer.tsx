/**
 * Collapsible 重新生成空间 drawer: engine + quality parameters (POST /api/spaces/{id}/reconstruct).
 * Disabled with a plain-language reason when the raw video is gone or the computer is offline.
 * 重新生成空间抽屉（高级选项）。
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { EngineName, PresetName, ReconstructRequest, SpaceDetail } from "../../api/types";
import { engineLabel, formatCount, formatPsnr, reconstructionEngines } from "../format";
import { Icon } from "./Icon";

// Mirrors the Worker's preset table (apps/worker/app/config.py `resolve_preset_params`).
type Preset = Exclude<PresetName, "custom">;
const LABELS = { fast: "快速", balanced: "标准", high: "超清" };
const DEFAULTS = {
  fast: { target_frames: 45, max_splats: 250_000, iterations: 3500 },
  balanced: { target_frames: 80, max_splats: 500_000, iterations: 7000 },
  high: { target_frames: 120, max_splats: 800_000, iterations: 12_000 },
};
const CLOUD_DEFAULTS = {
  fast: { target_frames: 60, max_splats: 350_000, iterations: 5000 },
  balanced: { target_frames: 100, max_splats: 600_000, iterations: 10_000 },
  high: { target_frames: 150, max_splats: 1_000_000, iterations: 18_000 },
};

type ModelVersion = import("../../api/types").ModelVersion;
interface Props {
  presets?: import("../../api/types").PairingInfo["presets"];
  api: import("../../api/client").ApiClient;
  onRestore(updated: SpaceDetail): void;
  space: SpaceDetail;
  engines: EngineName[];
  defaultEngine: EngineName | null;
  disabledReason: string | null;
  onSubmit(req: ReconstructRequest): Promise<void>;
  onClose(): void;
}

const ITER_MIN = 1000;
const ITER_MAX = 50_000;
const clampIters = (raw: string, fallback: number): number => {
  const v = Math.round(Number(raw));
  return Number.isFinite(v) && raw.trim() !== "" ? Math.max(ITER_MIN, Math.min(ITER_MAX, v)) : fallback;
};

type Edits = { frames?: number; splats?: number; itersText?: string };

/** Polling can replace the preset table. Keep only user edits in state and resolve untouched fields live. */
export function reconstructionDraft(engine: EngineName, preset: Preset, presets: Props["presets"], edits: Edits) {
  const base = presets?.[engine]?.[preset] ?? (engine === "gsplat" ? CLOUD_DEFAULTS : DEFAULTS)[preset];
  const frames = edits.frames ?? base.target_frames;
  const splats = edits.splats ?? base.max_splats;
  const itersText = edits.itersText ?? String(base.iterations);
  const iters = clampIters(itersText, base.iterations);
  const changes: ReconstructRequest = {};
  if (frames !== base.target_frames) changes.target_frames = frames;
  if (splats !== base.max_splats) changes.max_splats = splats;
  if (iters !== base.iterations) changes.iterations = iters;
  // Sending "custom" discards the baseline's unexposed image resolution and SH degree.
  return { base, frames, splats, itersText, iters, custom: Object.keys(changes).length > 0,
    request: { engine, preset, ...changes } };
}

export function ReconstructDrawer({ space, presets, api, onRestore, engines, defaultEngine, disabledReason, onSubmit, onClose }: Props): JSX.Element {
  const [history, setHistory] = useState<ModelVersion[]>([]);
  const [restoreCamera,setRestoreCamera] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const versionsPath = "/api/spaces/" + encodeURIComponent(space.id) + "/versions";
  useEffect(() => {
    if (!space.model_version) return;
    let live = true;
    void api.request<{versions: ModelVersion[]}>(versionsPath).then(
      data => { if (live) setHistory(data.versions.filter(v => !v.active)); },
      () => { if (live) setHistoryError("版本列表暂不可用"); },
    );
    return () => { live = false; };
  }, [api, versionsPath, space.model_version]);
  const startPreset = space.reconstruction.preset === "custom" ? "balanced" : space.reconstruction.preset;
  const source = space.reconstruction.engine;
  const engineList = reconstructionEngines(source, engines);
  // Re-run with the engine that produced the current model when the node still offers it.
  const startEngine = source !== "device" && engineList.includes(source)
    ? source
    : defaultEngine && engineList.includes(defaultEngine) ? defaultEngine : engineList[0] ?? "brush";
  const [engine, setEngine] = useState<EngineName>(startEngine);
  const [preset, setPreset] = useState<Preset>(startPreset);
  const [edits, setEdits] = useState<Edits>({});
  const { base, frames, splats, itersText, iters, custom, request } = reconstructionDraft(engine, preset, presets, edits);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const commitIterations = (): void => {
    setEdits(prev => ({ ...prev, itersText: iters === base.iterations ? undefined : String(iters) }));
  };
  const reason = disabledReason ?? (!engineList.includes(engine) ? "所选引擎暂不可用，请检查电脑配置或选择其他方式" : null);

  return (
    <div class="ks-glass-panel ks-drawer" role="dialog" aria-label="重新生成空间">
      <header class="ks-glass-panel__head">
        <span>重新生成空间</span>
        <span
          class="ks-drawer__current"
          title={[engineLabel(space.reconstruction.engine), `${formatCount(space.reconstruction.splat_count)} splats`, formatPsnr(space.reconstruction.psnr)].filter(Boolean).join(" · ")}
        >
          当前由「{engineLabel(space.reconstruction.engine, "short")}」生成
        </span>
        <button type="button" class="ks-iconbtn ks-iconbtn--glass ks-iconbtn--sm" aria-label="收起" onClick={onClose}><Icon name="chevronDown" size={16} /></button>
      </header>
      {history.length > 0 && <details class="ks-dfield">
        <summary>历史版本 · {history.length}</summary>
        <label><input type="checkbox" checked={restoreCamera} onChange={e => setRestoreCamera(e.currentTarget.checked)} />
          同坐标系时也恢复历史视角</label>
        {history.map(v => <button type="button" class="ks-btn ks-btn--glass ks-btn--sm" disabled={busy}
          key={v.version} onClick={async () => {
            if (busyRef.current) return;
            busyRef.current = true;
            setBusy(true);
            try {
              const path = versionsPath + "/" + v.version + "/restore" + (restoreCamera ? "?restore_camera=true" : "");
              onRestore(await api.request<SpaceDetail>(path, {method: "POST"}));
              onClose();
            } catch (e) { setHistoryError(String(e)); }
            finally { busyRef.current = false; if (aliveRef.current) setBusy(false); }
          }}>恢复 {v.reconstruction.created_at.slice(0, 19).replace("T", " ")} · {v.publication === "preview" ? "预览" : engineLabel(v.reconstruction.engine, "short")}</button>)}
      </details>}
      {historyError && <small role="alert">{historyError}</small>}
      <div class="ks-drawer__grid">
        <div class="ks-dfield">
          <span>生成方式</span>
          <div class="ks-segmented ks-segmented--dark" role="radiogroup" aria-label="生成方式">
            {engineList.map((en) => (
              <button
                type="button"
                key={en}
                role="radio"
                aria-checked={engine === en}
                class={engine === en ? "is-on" : ""}
                title={engineLabel(en)}
                data-engine={en}
                onClick={() => { if (engine !== en) { setEngine(en); setEdits({}); } }}
              >
                {engineLabel(en, "short")}
              </button>
            ))}
          </div>
          <small class="ks-dfield__hint" data-engine-label={engineList.includes(engine) ? engine : undefined}>
            {engineList.includes(engine) ? engineLabel(engine) : engineList.length > 0 ? "请选择可用的生成方式" : "暂无可用的重建引擎"}
          </small>
        </div>
        <div class="ks-dfield">
          <span>预设{custom && <em> · 已微调</em>}</span>
          <div class="ks-segmented ks-segmented--dark">
            {(Object.keys(LABELS) as Preset[]).map((p) => (
              <button type="button" key={p} class={preset === p ? "is-on" : ""} onClick={() => { setPreset(p); setEdits({}); }}>{LABELS[p]}</button>
            ))}
          </div>
        </div>
        <label class="ks-dfield">
          <span>画面帧数 <b class="num">{frames}</b></span>
          <input type="range" min={30} max={200} step={5} value={frames} onInput={e => {
            const value = Number(e.currentTarget.value);
            setEdits(prev => ({ ...prev, frames: value === base.target_frames ? undefined : value }));
          }} />
        </label>
        <label class="ks-dfield">
          <span>细节上限 <b class="num">{formatCount(splats)}</b></span>
          <input type="range" min={100_000} max={1_500_000} step={50_000} value={splats} onInput={e => {
            const value = Number(e.currentTarget.value);
            setEdits(prev => ({ ...prev, splats: value === base.max_splats ? undefined : value }));
          }} />
        </label>
        <label class="ks-dfield">
          <span>训练轮数</span>
          <input
            class="ks-dinput num"
            type="number"
            min={ITER_MIN}
            max={ITER_MAX}
            step={1000}
            value={itersText}
            onInput={e => {
              const value = e.currentTarget.value;
              setEdits(prev => ({ ...prev, itersText: value }));
            }}
            onBlur={commitIterations}
          />
        </label>
        <div class="ks-dfield ks-drawer__submit" title={reason ?? undefined}>
          <button
            type="button"
            class="ks-btn ks-btn--primary"
            disabled={reason !== null || busy}
            onClick={async () => {
              if (reason || busyRef.current) return;
              if (engine === "gsplat" && !window.confirm("使用 Colab 云端 GPU 训练？将发送抽帧图片和稀疏点云，可能消耗付费算力。")) return;
              if (engine === "mock" && !window.confirm("演示模式只会生成示例模型，并将它设为当前版本。继续吗？")) return;
              commitIterations();
              busyRef.current = true;
              setBusy(true);
              try {
                await onSubmit(request);
              } finally {
                busyRef.current = false;
                if (aliveRef.current) setBusy(false);
              }
            }}
          >
            <Icon name="refresh" size={16} />{busy ? "提交中…" : "开始重新生成"}
          </button>
          <small>{reason ?? "新版本完成前，当前空间仍可正常浏览"}</small>
        </div>
      </div>
    </div>
  );
}
