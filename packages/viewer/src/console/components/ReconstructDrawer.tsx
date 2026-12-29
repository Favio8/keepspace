/**
 * Collapsible 重新生成空间 drawer: engine + quality parameters (POST /api/spaces/{id}/reconstruct).
 * Disabled with a plain-language reason when the raw video is gone or the computer is offline.
 * 重新生成空间抽屉（高级选项）。
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { EngineName, PresetName, ReconstructRequest, SpaceDetail } from "../../api/types";
import { engineLabel, formatCount, formatPsnr, visibleEngines } from "../format";
import { Icon } from "./Icon";

// Mirrors the Worker's preset table (apps/worker/app/config.py `resolve_preset_params`).
const DEFAULTS: Record<Exclude<PresetName, "custom">, { label: string; frames: number; splats: number; iters: number }> = {
  fast: { label: "快速", frames: 45, splats: 250_000, iters: 3500 },
  balanced: { label: "标准", frames: 80, splats: 500_000, iters: 7000 },
  high: { label: "超清", frames: 120, splats: 800_000, iters: 12_000 },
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
  // The demo `mock` engine is hidden once the node offers a real one.
  const engineList = visibleEngines(engines.length ? engines : [space.reconstruction.engine]);
  // Re-run with the engine that produced the current model when the node still offers it.
  const startEngine = engineList.includes(space.reconstruction.engine)
    ? space.reconstruction.engine
    : defaultEngine && engineList.includes(defaultEngine) ? defaultEngine : engineList[0]!;
  const [engine, setEngine] = useState<EngineName>(startEngine);
  const PRESETS = { ...DEFAULTS };
  for (const p of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const configured = presets?.[engine]?.[p];
    if (configured) PRESETS[p] = {
      label: DEFAULTS[p].label, frames: configured.target_frames,
      splats: configured.max_splats, iters: configured.iterations,
    };
  }
  const [preset, setPreset] = useState<Exclude<PresetName, "custom">>(startPreset);
  const [frames, setFrames] = useState(PRESETS[startPreset].frames);
  const [splats, setSplats] = useState(PRESETS[startPreset].splats);
  // Free-form text while typing; clamped only on blur / submit.
  const [itersText, setItersText] = useState(String(PRESETS[startPreset].iters));
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const iters = clampIters(itersText, PRESETS[preset].iters);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const engineListKey = engineList.join(",");
  useEffect(() => {
    if (engineList.length > 0 && !engineList.includes(engine)) {
      setEngine(defaultEngine && engineList.includes(defaultEngine) ? defaultEngine : engineList[0]!);
    }
  }, [engineListKey, engine, defaultEngine]);

  const pickPreset = (p: Exclude<PresetName, "custom">): void => {
    setPreset(p);
    setFrames(PRESETS[p].frames);
    setSplats(PRESETS[p].splats);
    setItersText(String(PRESETS[p].iters));
  };
  useEffect(() => { pickPreset(preset); }, [engine, presets]);
  const custom = frames !== PRESETS[preset].frames || splats !== PRESETS[preset].splats || iters !== PRESETS[preset].iters;
  const disabled = disabledReason !== null;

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
                onClick={() => setEngine(en)}
              >
                {engineLabel(en, "short")}
              </button>
            ))}
          </div>
          <small class="ks-dfield__hint" data-engine-label={engine}>{engineLabel(engine)}</small>
        </div>
        <div class="ks-dfield">
          <span>预设{custom && <em> · 自定义</em>}</span>
          <div class="ks-segmented ks-segmented--dark">
            {(Object.keys(PRESETS) as Array<keyof typeof PRESETS>).map((p) => (
              <button type="button" key={p} class={preset === p && !custom ? "is-on" : ""} onClick={() => pickPreset(p)}>{PRESETS[p].label}</button>
            ))}
          </div>
        </div>
        <label class="ks-dfield">
          <span>画面帧数 <b class="num">{frames}</b></span>
          <input type="range" min={30} max={200} step={5} value={frames} onInput={(e) => setFrames(Number((e.target as HTMLInputElement).value))} />
        </label>
        <label class="ks-dfield">
          <span>细节上限 <b class="num">{formatCount(splats)}</b></span>
          <input type="range" min={100_000} max={1_500_000} step={50_000} value={splats} onInput={(e) => setSplats(Number((e.target as HTMLInputElement).value))} />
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
            onInput={(e) => setItersText((e.target as HTMLInputElement).value)}
            onBlur={() => setItersText(String(iters))}
          />
        </label>
        <div class="ks-dfield ks-drawer__submit" title={disabledReason ?? undefined}>
          <button
            type="button"
            class="ks-btn ks-btn--primary"
            disabled={disabled || busy}
            onClick={async () => {
              if (disabled || busyRef.current) return;
              if (engine === "gsplat" && !window.confirm("使用 Colab 云端 GPU 训练？将发送抽帧图片和稀疏点云，可能消耗付费算力。")) return;
              setItersText(String(iters));
              busyRef.current = true;
              setBusy(true);
              try {
                await onSubmit(custom ? { engine, preset: "custom", target_frames: frames, max_splats: splats, iterations: iters } : { engine, preset });
              } finally {
                busyRef.current = false;
                if (aliveRef.current) setBusy(false);
              }
            }}
          >
            <Icon name="refresh" size={16} />{busy ? "提交中…" : "开始重新生成"}
          </button>
          <small>{disabledReason ?? "新版本完成前，当前空间仍可正常浏览"}</small>
        </div>
      </div>
    </div>
  );
}
