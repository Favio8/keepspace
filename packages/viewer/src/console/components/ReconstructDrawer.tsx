/**
 * Collapsible Engine Parameters & Reconstruct drawer (POST /api/spaces/{id}/reconstruct).
 * Disabled with "原始素材已清理，无法重算" when the raw video is gone.
 * 引擎参数与重算抽屉。
 */
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { EngineName, PresetName, ReconstructRequest, SpaceDetail } from "../../api/types";
import { engineLabel, formatCount, formatPsnr } from "../format";
import { Icon } from "./Icon";

// Mirrors the Worker's preset table (apps/worker/app/config.py `resolve_preset_params`).
const PRESETS: Record<Exclude<PresetName, "custom">, { label: string; frames: number; splats: number; iters: number }> = {
  fast: { label: "快速", frames: 45, splats: 250_000, iters: 3500 },
  balanced: { label: "均衡", frames: 80, splats: 500_000, iters: 7000 },
  high: { label: "高清", frames: 130, splats: 800_000, iters: 12_000 },
};

interface Props {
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

export function ReconstructDrawer({ space, engines, defaultEngine, disabledReason, onSubmit, onClose }: Props): JSX.Element {
  const startPreset = space.reconstruction.preset === "custom" ? "balanced" : space.reconstruction.preset;
  const engineList = engines.length ? engines : [space.reconstruction.engine];
  // Re-run with the engine that produced the current model when the node still offers it.
  const startEngine = engineList.includes(space.reconstruction.engine)
    ? space.reconstruction.engine
    : defaultEngine && engineList.includes(defaultEngine) ? defaultEngine : engineList[0]!;
  const [engine, setEngine] = useState<EngineName>(startEngine);
  const [preset, setPreset] = useState<Exclude<PresetName, "custom">>(startPreset);
  const [frames, setFrames] = useState(PRESETS[startPreset].frames);
  const [splats, setSplats] = useState(PRESETS[startPreset].splats);
  // Free-form text while typing; clamped only on blur / submit.
  const [itersText, setItersText] = useState(String(PRESETS[startPreset].iters));
  const [busy, setBusy] = useState(false);
  const iters = clampIters(itersText, PRESETS[preset].iters);

  const pickPreset = (p: Exclude<PresetName, "custom">): void => {
    setPreset(p);
    setFrames(PRESETS[p].frames);
    setSplats(PRESETS[p].splats);
    setItersText(String(PRESETS[p].iters));
  };
  const custom = frames !== PRESETS[preset].frames || splats !== PRESETS[preset].splats || iters !== PRESETS[preset].iters;
  const disabled = disabledReason !== null;

  return (
    <div class="ks-glass-panel ks-drawer" role="dialog" aria-label="引擎参数与重算">
      <header class="ks-glass-panel__head">
        <span>引擎参数与重算</span>
        <span class="ks-drawer__current mono" title={engineLabel(space.reconstruction.engine)}>
          当前 {space.reconstruction.engine} · {formatCount(space.reconstruction.splat_count)} splats
          {formatPsnr(space.reconstruction.psnr) && ` · ${formatPsnr(space.reconstruction.psnr)}`}
        </span>
        <button type="button" class="ks-iconbtn ks-iconbtn--glass ks-iconbtn--sm" aria-label="收起" onClick={onClose}><Icon name="chevronDown" size={16} /></button>
      </header>
      <div class="ks-drawer__grid">
        <div class="ks-dfield">
          <span>引擎</span>
          <div class="ks-segmented ks-segmented--dark" role="radiogroup" aria-label="重建引擎">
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
          <span>抽帧数 <b class="num">{frames}</b></span>
          <input type="range" min={30} max={200} step={5} value={frames} onInput={(e) => setFrames(Number((e.target as HTMLInputElement).value))} />
        </label>
        <label class="ks-dfield">
          <span>最大高斯数 <b class="num">{formatCount(splats)}</b></span>
          <input type="range" min={100_000} max={1_500_000} step={50_000} value={splats} onInput={(e) => setSplats(Number((e.target as HTMLInputElement).value))} />
        </label>
        <label class="ks-dfield">
          <span>迭代步数</span>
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
              setItersText(String(iters));
              setBusy(true);
              try {
                await onSubmit({ engine, preset: custom ? "custom" : preset, target_frames: frames, max_splats: splats, iterations: iters });
              } finally {
                setBusy(false);
              }
            }}
          >
            <Icon name="refresh" size={16} />{busy ? "提交中…" : "重新训练"}
          </button>
          <small>{disabledReason ?? "旧模型在新版本完成前仍可浏览"}</small>
        </div>
      </div>
    </div>
  );
}
