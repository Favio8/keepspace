/**
 * Right main 3D workspace: full-bleed #0B0B0C viewer + floating frosted HUD, mode capsule,
 * Pin sheet, Pin list, the Engine & Reconstruct drawer, photo Lightbox and the toast stack
 * (rendered inside this root so it stays visible in fullscreen).
 * 右侧 3D 工作区：全幅查看器 + 悬浮 HUD + 底部工具胶囊 + 锚点抽屉 + 重算抽屉 + 大图浏览 + 通知。
 */
import type { ComponentChildren, JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRef } from "preact/hooks";
import type { CameraPose, MemoryPin, Vec3, ViewerMode } from "../../bridge/protocol";
import { stripVaultSig } from "../../api/hmac";
import type { EngineName, ReconstructRequest, SpaceDetail } from "../../api/types";
import { toast } from "../toast";
import { useViewerEngine } from "../useViewerEngine";
import { ExposureControl, HudButton, HudInfo, Toolbar, Waveform, type SpaceEdit, type ToolItem } from "./Hud";
import { Icon } from "./Icon";
import { Lightbox, PinCard, PinEditor } from "./PinSheet";
import { PinList } from "./PinList";
import { ReconstructDrawer } from "./ReconstructDrawer";
import { Toasts } from "./Toasts";

type Sheet = { kind: "create"; position: Vec3; frame: string } | { kind: "view"; pinId: string }
  | { kind: "edit"; pinId: string; opened: MemoryPin; frame: string } | null;
type Panel = "pins" | "reconstruct" | null;

/** Right-hand pin sheet footprint (380 px wide + 28 px margin). */
const SHEET_SPACE_PX = 408;
const DISCARD_PROMPT = "这段记忆还没有保存，确定放弃修改吗？";

export interface WorkspaceProps {
  space: SpaceDetail | null;
  /** A space is selected but its manifest has not arrived yet (switching spaces). */
  loadingSpaceId: string | null;
  splatUrl: string | null;
  audioUrl: string | null;
  canWrite: boolean;
  canReconstruct: boolean;
  demo: boolean;
  engines: EngineName[];
  defaultEngine: EngineName | null;
  overlay: ComponentChildren;
  /** Exposes the unsaved-pin-draft guard so App can confirm before switching spaces. */
  canLeaveRef?: MutableRef<(() => boolean) | null>;
  photoUrl(path: string): string;
  onSavePins(pins: MemoryPin[], base?: MemoryPin, reposition?:string, draftFrame?:string): Promise<void>;
  onUploadPhoto(file: File): Promise<string>;
  onSetDefaultView(camera: CameraPose): Promise<void>;
  presets?: import("../../api/types").PairingInfo["presets"];
  versionsApi: import("../../api/client").ApiClient;
  onRestore(updated: SpaceDetail): void;
  onReconstruct(req: ReconstructRequest): Promise<void>;
  onRenameSpace(edit: SpaceEdit): Promise<void>;
  onDeleteSpace(purgeOriginal:boolean): Promise<void>;
}

const typing = (e: KeyboardEvent): boolean => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
};

/** Any modal (pairing, upload dialog, photo lightbox) owns the keyboard while it is open. */
const modalOpen = (): boolean => document.querySelector(".ks-modal-backdrop") !== null;

export function Workspace(p: WorkspaceProps): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [mode, setModeState] = useState<ViewerMode>("orbit");
  const [sheet, setSheet] = useState<Sheet>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [lightbox, setLightbox] = useState<{ pinId: string; index: number } | null>(null);
  /** Display exposure of the HDR composite (session-wide, default 1.00×). */
  const [exposure, setExposure] = useState(1);
  /** P: pin markers hidden for clean photo viewing (without entering clean mode). */
  const [pinsHidden, setPinsHidden] = useState(false);
  /** The open PinEditor has unsaved changes. */
  const dirtyRef = useRef(false);
  const space = p.space;
  const pins = space?.pins ?? [];
  const relocating = useRef<string | null>(null);
  const spaceIdRef = useRef<string | null>(space?.id ?? null);
  spaceIdRef.current = space?.id ?? null;
  const modeRef = useRef<ViewerMode>(mode);
  modeRef.current = mode;
  const viewPin = sheet?.kind === "edit" ? sheet.opened :
    sheet?.kind === "view" ? pins.find((x) => x.id === sheet.pinId) ?? null : null;
  const sheetVisible = sheet?.kind === "create" || (sheet !== null && viewPin !== null);
  const editing = sheet?.kind === "create" || (sheet?.kind === "edit" && viewPin !== null);

  /** Pixels to keep a focused pin left of centre so the right-hand sheet does not cover it. */
  const sheetOffset = (): number => ((host.current?.clientWidth ?? 0) >= 640 ? SHEET_SPACE_PX / 2 : 0);

  /** Unsaved-draft guard: true when it is fine to leave the editor. */
  const confirmDiscard = (): boolean => {
    if (!editing || !dirtyRef.current) return true;
    if (!window.confirm(DISCARD_PROMPT)) return false;
    dirtyRef.current = false;
    return true;
  };
  if (p.canLeaveRef) p.canLeaveRef.current = confirmDiscard;
  useEffect(() => () => {
    if (p.canLeaveRef) p.canLeaveRef.current = null;
  }, [p.canLeaveRef]);

  const { engine, state } = useViewerEngine(host, {
    onPinPlaced: (position) => {
      if (state.error || state.phase !== "ready") {
        engine.current?.setDraftPin(null);
        toast("请先加载当前版本再放置锚点", "warn");
        return;
      }
      if (!confirmDiscard()) {
        // Keep the draft that is being written; drop the marker of the rejected tap.
        engine.current?.setDraftPin(sheet?.kind === "create" ? sheet.position : null);
        return;
      }
      const id = relocating.current;
      if (id && pins.some(pin => pin.id === id)) {
        relocating.current = null;
        void p.onSavePins(pins.map(pin => pin.id === id ? { ...pin, position } : pin),undefined,id)
          .then(() => toast("锚点已重新定位", "success"), error => toast(String(error), "error"));
        engine.current?.setDraftPin(null);
        setMode("orbit");
        return;
      }
      setSheet({ kind: "create", position, frame:space?.coordinate_frame_id ?? "legacy" });
    },
    onPinSelected: (pin) => {
      if (!confirmDiscard()) {
        engine.current?.setSelectedPin(sheet?.kind === "edit" ? sheet.pinId : null);
        return;
      }
      engine.current?.setDraftPin(null);
      setSheet({ kind: "view", pinId: pin.id });
      // Gently bring the clicked pin into the free part of the stage (not under the sheet).
      engine.current?.focusPin(pin.id, { gentle: true, offsetPx: sheetOffset() });
    },
    onError: (code, message) => {
      if (code === "ERR_NO_SURFACE_HIT") toast("请点击实体物体表面放置记忆", "warn", 2200);
      else if (code === "ERR_LOAD_FAILED") toast(`模型加载失败：${message}`, "error", 5000);
      else toast(message, code === "ERR_AUDIO_PLAYBACK" ? "warn" : "error");
    },
  });

  const splatUrlRef = useRef(p.splatUrl);
  splatUrlRef.current = p.splatUrl;
  const audioUrlRef = useRef(p.audioUrl);
  audioUrlRef.current = p.audioUrl;
  const splatUrlKey = stripVaultSig(p.splatUrl);
  const audioUrlKey = stripVaultSig(p.audioUrl);

  // Load / update space. Same spaceId + splatUrl ⇒ in-place pin & camera update (no reload).
  // Same spaceId + new splatUrl (HD export replacing the training preview, re-reconstruction)
  // ⇒ hot swap: the old model and camera stay on screen until the new one is decoded.
  // Keyed on signature-stripped URLs so 15-min HMAC bucket rotations never re-run `loadSpace`
  // (preserving playing audio & draft pins), while `reloadKey` ("重新加载") fetches with the
  // latest signed URLs from refs.
  useEffect(() => {
    const e = engine.current;
    const splatUrl = splatUrlRef.current;
    if (!e || !space || !splatUrl) return;
    void e.loadSpace({
      spaceId: space.id,
      splatUrl,
      ambientAudioUrl: audioUrlRef.current,
      initialCamera: space.initial_camera,
      coordinateFrame: space.coordinate_frame_id,
      pins: space.pins.filter(pin => !space.unplaced_pins?.[pin.id]),
    }, { keepView: true });
  }, [engine, space, splatUrlKey, audioUrlKey, reloadKey]);

  // Nothing selected (and nothing on its way): unload geometry, pins and audio.
  const nothingSelected = !space && !p.loadingSpaceId;
  useEffect(() => {
    if (nothingSelected) engine.current?.clear();
  }, [engine, nothingSelected]);

  const setMode = useCallback((m: ViewerMode, reset = false) => {
    if (m !== "pin") relocating.current = null;
    setModeState(m);
    engine.current?.setMode(m, reset);
  }, [engine]);

  // Layout effect: reset per-space UI before paint so a fast click can't be undone afterwards.
  useLayoutEffect(() => {
    setSheet(null);
    setPanel(null);
    setLightbox(null);
    dirtyRef.current = false;
    setMode("orbit");
  }, [space?.id, setMode]);

  // Auto-clear ghost sheet when the target pin disappears externally (e.g. edited/deleted elsewhere).
  useEffect(() => {
    if (sheet && sheet.kind !== "create" && !viewPin) {
      setSheet(null);
      dirtyRef.current = false;
      engine.current?.setSelectedPin(null);
    }
  }, [engine, sheet, viewPin]);

  // A pin sheet and the reconstruct drawer compete for the same lower-right area.
  useEffect(() => {
    if (sheetVisible) setPanel((x) => (x === "reconstruct" ? null : x));
    else setLightbox(null);
  }, [sheetVisible]);

  const closeSheet = useCallback(() => {
    setSheet(null);
    dirtyRef.current = false;
    engine.current?.setDraftPin(null);
    engine.current?.setSelectedPin(null);
  }, [engine]);

  useEffect(() => {
    if (sheet?.kind === "view" || sheet?.kind === "edit") engine.current?.setSelectedPin(sheet.pinId);
  }, [engine, sheet]);

  useEffect(() => {
    const onFs = (): void => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleFullscreen = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => toast("浏览器拒绝了全屏请求", "warn"));
  };

  useEffect(() => {
    engine.current?.setExposure(exposure);
  }, [engine, exposure]);
  useEffect(() => {
    engine.current?.setPinsHidden(pinsHidden);
  }, [engine, pinsHidden]);

  const toggleSway = (): void => {
    const e = engine.current;
    if (!e) return;
    if (e.isSwaying) {
      e.setSway(false);
      return;
    }
    if (mode === "pin") setMode("orbit"); // sway needs a free camera
    e.setSway(true);
  };

  const togglePins = (): void => {
    const next = !pinsHidden;
    setPinsHidden(next);
    if (pins.length > 0) toast(next ? "已隐藏记忆锚点 · 按 P 恢复" : "已显示记忆锚点", "info", 1600);
  };

  const toggleAudio = (): void => {
    if (state.audioAvailable) void engine.current?.toggleAudio();
    else toast("这个空间没有环境音", "info", 1800);
  };

  // One stable window listener; the latest handler lives in a ref (no re-subscribe per render).
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  onKeyRef.current = (e) => {
    if (e.defaultPrevented || !space || e.ctrlKey || e.metaKey || e.altKey) return;
    if (modalOpen()) return;
    if (typing(e)) {
      // Esc inside the pin sheet's own fields still leaves the sheet (behind the dirty guard).
      const inSheet = (e.target as HTMLElement).closest(".ks-sheet") !== null;
      if (e.key === "Escape" && inSheet && sheet && confirmDiscard()) closeSheet();
      return;
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (e.repeat && key !== "Escape") return;
    switch (key) {
      case "Escape":
        if (sheetVisible) {
          if (confirmDiscard()) closeSheet();
        } else if (panel) setPanel(null);
        else if (mode !== "orbit") setMode("orbit");
        return;
      case "1": setMode("orbit"); return;
      case "2": setMode("pin"); return;
      case "3": if (mode !== "clean") setPanel((x) => (x === "pins" ? null : "pins")); return;
      case "4": setMode(mode === "clean" ? "orbit" : "clean"); return;
      case "5": if (mode !== "clean" && !sheetVisible) setPanel((x) => (x === "reconstruct" ? null : "reconstruct")); return;
      case "m": toggleAudio(); return;
      case "o": toggleSway(); return;
      case "p": togglePins(); return;
      case "r": engine.current?.resetCamera(); return;
      case "f": toggleFullscreen(); return;
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => onKeyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const savePin = async (pin: MemoryPin, base?: MemoryPin): Promise<void> => {
    const targetSpaceId = space?.id ?? null;
    if (!targetSpaceId) return;
    const exists = pins.some((x) => x.id === pin.id);
    if (!exists && pins.length >= 100) throw new Error("已达到单空间 100 个锚点上限");
    await p.onSavePins(exists ? pins.map((x) => (x.id === pin.id ? pin : x)) : [...pins, pin], base,
      undefined,sheet && "frame" in sheet ? sheet.frame : undefined);
    if (spaceIdRef.current !== targetSpaceId) return;
    dirtyRef.current = false;
    engine.current?.setDraftPin(null);
    if (modeRef.current === "pin") setMode("orbit");
    setSheet({ kind: "view", pinId: pin.id });
    toast(exists ? "记忆已更新" : "记忆已钉在这里", "success");
  };

  const deletePin = async (id: string): Promise<void> => {
    const targetSpaceId = space?.id ?? null;
    if (!targetSpaceId) return;
    try {
      await p.onSavePins(pins.filter((x) => x.id !== id));
      if (spaceIdRef.current !== targetSpaceId) return;
      closeSheet();
      toast("记忆锚点已删除", "info");
    } catch (err) {
      if (spaceIdRef.current === targetSpaceId) {
        toast(`删除失败：${err instanceof Error ? err.message : String(err)}`, "error", 5000);
      }
    }
  };

  const pickPin = (pin: MemoryPin): void => {
    if (!confirmDiscard()) return;
    if (space?.unplaced_pins?.[pin.id]) {
      relocating.current = pin.id;
      setPanel(null);
      setSheet(null);
      setMode("pin");
      toast("请点击物体表面，重新定位「" + pin.title + "」", "info");
      return;
    }
    engine.current?.focusPin(pin.id, { offsetPx: sheetOffset() });
    setSheet({ kind: "view", pinId: pin.id });
  };

  const saveView = async (): Promise<void> => {
    const e = engine.current;
    const targetSpaceId = space?.id ?? null;
    if (!e || !targetSpaceId || state.phase !== "ready" || state.error || e.loadedSpaceId !== targetSpaceId) return;
    const cam = e.getCameraPose();
    try {
      await p.onSetDefaultView(cam);
      if (spaceIdRef.current !== targetSpaceId) return;
      e.setInitialCamera(cam);
      toast(p.demo ? "演示模式：默认视角仅在本次会话生效" : "已设为默认封面视角", "success");
    } catch (err) {
      if (spaceIdRef.current === targetSpaceId) {
        toast(`保存视角失败：${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
  };

  const onDirtyChange = useCallback((d: boolean) => {
    dirtyRef.current = d;
  }, []);
  const closeLightbox = useCallback(() => setLightbox(null), []);

  const clean = mode === "clean";
  const noRawReason = !space?.has_raw_video ? "当前空间未附带原片，无法重新生成" : !p.canReconstruct ? "电脑离线或演示模式下无法重新生成" : null;
  const readOnlyReason = p.canWrite ? null : p.demo ? "演示模式下无法修改空间" : "节点离线，无法修改空间";

  const tools: ToolItem[] = [
    { key: "orbit", icon: "orbit", label: "漫游", active: mode === "orbit", title: "漫游 (1)", onClick: () => setMode("orbit") },
    { key: "pin", icon: "pin", label: "钉记忆", active: mode === "pin", title: "钉记忆 (2)", onClick: () => setMode(mode === "pin" ? "orbit" : "pin") },
    { key: "pins", icon: "list", label: "锚点列表", active: panel === "pins", title: "锚点列表 (3)", onClick: () => setPanel(panel === "pins" ? null : "pins") },
    { key: "clean", icon: "clean", label: "纯净模式", active: clean, title: "纯净模式 (4)", onClick: () => setMode("clean") },
    { key: "rec", icon: "sliders", label: "重新生成", active: panel === "reconstruct", title: "重新生成空间 (5)", onClick: () => setPanel(panel === "reconstruct" ? null : "reconstruct") },
  ];

  const loadingPct = state.progress === null ? null : Math.round(state.progress * 100);
  const lightboxPin = lightbox && viewPin && viewPin.id === lightbox.pinId ? viewPin : null;

  return (
    <main class={`ks-workspace${clean ? " is-clean" : ""}${sheetVisible ? " has-sheet" : ""}`} ref={root} data-mode={mode}
      aria-busy={state.phase === "loading" || !!p.loadingSpaceId}
      data-loaded-space={state.phase === "ready" && !state.error ? state.info?.spaceId : undefined}>
      <div class="ks-stage" ref={host} />
      <div class="ks-stage__frame" aria-hidden="true" />

      {!space && !p.loadingSpaceId && !p.overlay && (
        <div class="ks-empty-stage">
          <span class="ks-empty-stage__mark"><Icon name="orbit" size={30} /></span>
          <h2>选择一段空间记忆</h2>
          <p>从左侧相册中挑一个空间，或把一段环绕拍摄的视频拖进窗口开始记录。</p>
        </div>
      )}

      {!space && p.loadingSpaceId && !p.overlay && (
        <div class="ks-loading ks-loading--soft" aria-live="polite">
          <div class="ks-loading__ring" />
          <span class="num">正在打开空间…</span>
        </div>
      )}

      {space && state.phase === "loading" && (
        <div class="ks-loading">
          <div class="ks-loading__ring" />
          <span class="num">{loadingPct === null ? "载入中…" : `正在载入空间 ${loadingPct}%`}</span>
        </div>
      )}
      {space && state.phase === "ready" && state.error && (
        <button type="button" class="ks-hint ks-glass" onClick={() => setReloadKey(k => k + 1)}>新版加载失败，正在显示旧模型 · 重试</button>
      )}
      {space && state.phase === "error" && (
        <div class="ks-loading ks-loading--error" role="alert">
          <Icon name="alert" size={22} />
          <span>模型加载失败</span>
          <small class="mono">{state.error}</small>
          <button type="button" class="ks-btn ks-btn--sm ks-btn--glass" onClick={() => setReloadKey((k) => k + 1)}>
            <Icon name="refresh" size={14} />重新加载
          </button>
        </div>
      )}
      {!state.webgl2 && <div class="ks-loading ks-loading--error"><Icon name="alert" size={22} /><span>此浏览器不支持 WebGL2</span></div>}

      {space && (
        <>
          <div class="ks-hud ks-hud--tl">
            <HudInfo
              space={space}
              format={state.info?.format ?? null}
              renderInfo={state.info}
              readOnlyReason={readOnlyReason}
              onRename={p.onRenameSpace}
              onDelete={p.onDeleteSpace}
            />
          </div>
          <div class="ks-hud ks-hud--tr ks-glass ks-hud-actions">
            {state.audioAvailable && (
              <HudButton icon="wave" label={state.audioPlaying ? "关闭环境音 (M)" : "播放环境音 (M)"} active={state.audioPlaying} onClick={toggleAudio}>
                <Waveform playing={state.audioPlaying} />
              </HudButton>
            )}
            <HudButton
              icon="sway"
              label={state.swaying ? "停止空间微动 (O)" : "空间微动 · 漫游展示 (O)"}
              active={state.swaying}
              onClick={toggleSway}
            />
            <ExposureControl value={exposure} onChange={setExposure} />
            <HudButton icon="reset" label="复位视角 (R)" onClick={() => engine.current?.resetCamera()} />
            <HudButton icon="camera" label="设为默认封面视角" onClick={() => void saveView()}
              disabled={(!p.canWrite && !p.demo) || state.phase !== "ready" || !!state.error} />
            <HudButton icon={fullscreen ? "exitFullscreen" : "fullscreen"} label={fullscreen ? "退出全屏 (F)" : "全屏 (F)"} onClick={toggleFullscreen} />
          </div>
          {!clean && mode !== "pin" && !panel && Object.keys(space.unplaced_pins ?? {}).length > 0 &&
            <button class="ks-hint ks-glass" type="button" onClick={() => setPanel("pins")}>部分锚点需重新定位 · 查看列表</button>}
          {mode === "pin" && !sheet && (
            <div class="ks-hint ks-glass"><Icon name="pin" size={14} />点击物体表面，钉下一段记忆 · Esc 退出</div>
          )}
          <div class="ks-hud ks-hud--bottom"><Toolbar items={tools} /></div>
          {clean && (
            <button type="button" class="ks-clean-exit ks-glass" onClick={() => setMode("orbit")}>
              <Icon name="clean" size={14} />退出纯净模式
            </button>
          )}

          {panel === "pins" && !clean && (
            <PinList pins={pins.map(pin => space.unplaced_pins?.[pin.id] ? { ...pin, title: "待定位 · " + pin.title } : pin)} selectedId={viewPin?.id ?? null} onPick={pickPin} onClose={() => setPanel(null)} onStartPin={() => { setPanel(null); setMode("pin"); }} />
          )}
          {panel === "reconstruct" && !clean && (
            <ReconstructDrawer
              space={space}
              engines={p.engines}
              defaultEngine={p.defaultEngine}
              presets={p.presets}
              api={p.versionsApi}
              onRestore={p.onRestore}
              disabledReason={noRawReason}
              onClose={() => setPanel(null)}
              onSubmit={async (req) => {
                try {
                  await p.onReconstruct(req);
                  setPanel(null);
                } catch {
                  /* error toasted by caller; keep drawer open so custom parameters aren't lost */
                }
              }}
            />
          )}

          {sheet?.kind === "create" && (
            <PinEditor
              key={sheet.position.join(",")}
              initial={null}
              position={sheet.position}
              canUpload={p.canWrite}
              photoUrl={p.photoUrl}
              onUploadPhoto={p.onUploadPhoto}
              onSave={savePin}
              onClose={() => {
                if (confirmDiscard()) closeSheet();
              }}
              onDirtyChange={onDirtyChange}
            />
          )}
          {sheet?.kind === "edit" && viewPin && (
            <PinEditor
              key={`e${viewPin.id}`}
              initial={viewPin}
              position={viewPin.position}
              canUpload={p.canWrite}
              photoUrl={p.photoUrl}
              onUploadPhoto={p.onUploadPhoto}
              onSave={savePin}
              onClose={() => {
                if (!confirmDiscard()) return;
                dirtyRef.current = false;
                setSheet({ kind: "view", pinId: viewPin.id });
              }}
              onDirtyChange={onDirtyChange}
            />
          )}
          {sheet?.kind === "view" && viewPin && (
            <PinCard
              pin={viewPin}
              photoUrl={p.photoUrl}
              onClose={closeSheet}
              onEdit={() => setSheet({ kind: "edit", pinId: viewPin.id, opened:viewPin,
                frame:space.unplaced_pins?.[viewPin.id] ?? space.coordinate_frame_id ?? "legacy" })}
              onDelete={() => deletePin(viewPin.id)}
              onFocus={() => engine.current?.focusPin(viewPin.id, { offsetPx: sheetOffset() })}
              onOpenPhoto={(index) => setLightbox({ pinId: viewPin.id, index })}
            />
          )}
          {lightboxPin && lightbox && (
            <Lightbox photos={lightboxPin.photos} start={lightbox.index} photoUrl={p.photoUrl} onClose={closeLightbox} />
          )}
        </>
      )}
      {p.overlay}
      <Toasts />
    </main>
  );
}
