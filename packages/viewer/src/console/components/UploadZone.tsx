/**
 * Drag-and-drop video area + confirmation dialog (title / location / preset / engine / audio).
 * 拖拽上传区：拖入视频后确认标题、地点、预设，再走分片断点续传。
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { EngineName, PresetName } from "../../api/types";
import { probeVideoDuration, type UploadMeta } from "../../api/uploader";
import { engineLabel, formatBytes, isoWithOffset, visibleEngines } from "../format";
import { toast } from "../toast";
import { Icon } from "./Icon";
import { Modal } from "./Modal";

const MAX_DURATION = 180;
const MAX_SIZE = 2 * 1024 ** 3;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

interface ZoneProps {
  disabled: boolean;
  disabledReason?: string;
  engines: EngineName[];
  defaultEngine: EngineName | null;
  onSubmit(file: File, meta: UploadMeta): void;
  /** A file picked elsewhere (window-wide drop veil, "+ 上传视频" button); `seq` makes repeats count. */
  incoming?: { file: File; seq: number } | null;
  /** Called once `incoming` has been taken over (so a remount never re-opens it). */
  onIncomingConsumed?(): void;
  /** Render only the confirmation dialog (collapsed sidebar rail): no visible drop area. */
  bare?: boolean;
}

/** Returns a user-facing reason when `f` cannot be uploaded, else null. */
export function rejectVideo(f: File): string | null {
  if (!f.type.startsWith("video/") && !VIDEO_EXT.test(f.name)) return "请选择视频文件（.mp4 / .mov）";
  if (f.size > MAX_SIZE) return "视频超过 2 GB 上限";
  return null;
}

export function UploadZone({ disabled, disabledReason, engines, defaultEngine, onSubmit, incoming, onIncomingConsumed, bare }: ZoneProps): JSX.Element {
  const [over, setOver] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const accept = (f: File | undefined): void => {
    setError(null);
    if (!f) return;
    const reason = rejectVideo(f);
    if (reason) return setError(reason);
    setFile(f);
  };

  useEffect(() => {
    if (!incoming) return;
    onIncomingConsumed?.();
    if (disabled) {
      toast(disabledReason ?? "当前无法上传", "warn");
      return;
    }
    const reason = rejectVideo(incoming.file);
    if (reason) toast(reason, "warn");
    else accept(incoming.file);
    // Only a new `seq` (a new pick) should open the dialog.
  }, [incoming?.seq]);

  const dialog = file && (
    <UploadDialog
      file={file}
      engines={engines}
      defaultEngine={defaultEngine}
      onCancel={() => setFile(null)}
      onConfirm={(meta) => {
        onSubmit(file, meta);
        setFile(null);
      }}
    />
  );
  if (bare) return <>{dialog || null}</>;

  return (
    <>
      <div
        class={`ks-dropzone${over ? " is-over" : ""}${disabled ? " is-disabled" : ""}`}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled}
        title={disabled ? disabledReason : "拖入或点击选择环绕拍摄的视频"}
        onClick={() => !disabled && input.current?.click()}
        onKeyDown={(e) => !disabled && (e.key === "Enter" || e.key === " ") && input.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (!disabled) accept(e.dataTransfer?.files[0]);
        }}
      >
        <span class="ks-dropzone__icon"><Icon name="upload" size={18} /></span>
        <span class="ks-dropzone__text">
          <b>{disabled ? "上传不可用" : "拖入视频 · 记录新空间"}</b>
          <small>{disabled ? disabledReason : "支持 MP4 / MOV · 建议 30–60 秒"}</small>
        </span>
        <input
          ref={input}
          type="file"
          accept="video/*,.mp4,.mov,.m4v"
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            accept(el.files?.[0]);
            el.value = "";
          }}
        />
      </div>
      {error && <p class="ks-inline-error">{error}</p>}
      {dialog}
    </>
  );
}

interface DialogProps {
  file: File;
  engines: EngineName[];
  defaultEngine: EngineName | null;
  onCancel(): void;
  onConfirm(meta: UploadMeta): void;
}

function UploadDialog({ file, engines, defaultEngine, onCancel, onConfirm }: DialogProps): JSX.Element {
  const captured = new Date(file.lastModified || Date.now());
  const base = file.name.replace(/\.[^.]+$/, "");
  const [title, setTitle] = useState(`${captured.getFullYear()}.${String(captured.getMonth() + 1).padStart(2, "0")} ${base}`.slice(0, 60));
  const [location, setLocation] = useState("");
  const [preset, setPreset] = useState<PresetName>("balanced");
  // The demo `mock` engine is only offered when nothing real exists (or it is the node default,
  // so the preselected engine never silently changes).
  const shownEngines = visibleEngines(engines, defaultEngine);
  const [engine, setEngine] = useState<EngineName | null>(defaultEngine);
  const [audio, setAudio] = useState(true);
  const [duration, setDuration] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    void probeVideoDuration(file).then((d) => alive && setDuration(d));
    return () => {
      alive = false;
    };
  }, [file]);

  const tooLong = typeof duration === "number" && duration > MAX_DURATION;
  const tooShort = typeof duration === "number" && duration < 10;
  // duration === undefined → still probing metadata; wait so duration_sec is sent to /init.
  const probing = duration === undefined;
  const valid = title.trim().length > 0 && title.length <= 60 && !tooLong && !probing;

  const submit = (): void => {
    if (!valid) return;
    onConfirm({
      title: title.trim(),
      captured_at: isoWithOffset(captured),
      location: location.trim() ? { name: location.trim(), lat: null, lng: null } : null,
      extract_audio: audio,
      preset,
      engine,
      duration_sec: duration ?? null,
    });
  };

  return (
    <Modal
      title="记录新空间"
      subtitle="确认信息后开始上传并自动生成 3D 空间"
      onClose={onCancel}
      width={520}
      footer={
        <>
          <button type="button" class="ks-btn ks-btn--ghost" onClick={onCancel}>取消</button>
          <button type="button" class="ks-btn ks-btn--primary" disabled={!valid} title={probing ? "正在读取视频时长…" : undefined} onClick={submit}>
            <Icon name="upload" size={16} />{probing ? "读取时长…" : "开始上传"}
          </button>
        </>
      }
    >
      <div class="ks-filechip">
        <Icon name="film" size={18} />
        <span class="ks-filechip__name">{file.name}</span>
        <span class="num">{formatBytes(file.size)}</span>
        <span class="num">{duration === undefined ? "…" : duration === null ? "时长未知" : `${duration}s`}</span>
      </div>
      {tooLong && <p class="ks-inline-error">视频超过 180 秒，请先裁剪后再上传</p>}
      {tooShort && <p class="ks-inline-warn">视频短于 10 秒，视角可能不足，重建质量会受影响</p>}
      <form class="ks-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label class="ks-field">
          <span>标题</span>
          <input value={title} maxLength={60} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} required />
        </label>
        <label class="ks-field">
          <span>地点 <small>可选</small></span>
          <input value={location} maxLength={120} placeholder="例如：东区宿舍 402" onInput={(e) => setLocation((e.target as HTMLInputElement).value)} />
        </label>
        <div class="ks-field">
          <span>画质预设</span>
          <div class="ks-segmented">
            {(["fast", "balanced", "high"] as const).map((p) => (
              <button type="button" key={p} class={preset === p ? "is-on" : ""} onClick={() => setPreset(p)}>
                {p === "fast" ? "快速" : p === "balanced" ? "标准" : "超清"}
              </button>
            ))}
          </div>
        </div>
        {shownEngines.length > 0 && (
          <div class="ks-field">
            <span>生成方式</span>
            <div class="ks-segmented">
              {shownEngines.map((en) => (
                <button type="button" key={en} class={engine === en ? "is-on" : ""} title={engineLabel(en)} data-engine={en} onClick={() => setEngine(en)}>
                  {engineLabel(en, "short")}
                </button>
              ))}
            </div>
            {engine && <small class="ks-field__hint">{engineLabel(engine)}</small>}
          </div>
        )}
        <label class="ks-check">
          <input type="checkbox" checked={audio} onChange={(e) => setAudio((e.target as HTMLInputElement).checked)} />
          <span>同步提取现场环境音</span>
        </label>
      </form>
    </Modal>
  );
}
