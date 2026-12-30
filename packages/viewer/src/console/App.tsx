/**
 * Desktop Web Console root: left sidebar + right 3D workspace (PRD §4.1 B).
 * Below 1180 px the sidebar auto-collapses to its rail; a window-wide drop veil accepts
 * videos anywhere while the node is online; `?space=` mirrors the selection.
 * 桌面 Web 控制台：左侧栏 + 右侧 3D 工作区。
 */
import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { CameraPose, MemoryPin } from "../bridge/protocol";
import { ApiError } from "../api/client";
import type { EngineName, JobStatus, ReconstructRequest, SpaceDetail } from "../api/types";
import { uploadConfirmation, type UploadMeta } from "../api/uploader";
import { isTauriDesktop, notifyDesktopReady, onDesktopOpenPairing } from "../desktop/tauriBridge";
import type { SpaceEdit } from "./components/Hud";
import { Icon } from "./components/Icon";
import { OfflinePanel } from "./components/OfflinePanel";
import { PairingModal } from "./components/PairingModal";
import { Sidebar } from "./components/Sidebar";
import { Titlebar } from "./components/Titlebar";
import { rejectVideo, UploadDialog } from "./components/UploadZone";
import { Workspace } from "./components/Workspace";
import { loadDemoSpace, summaryFromDetail } from "./demo";
import { toast } from "./toast";
import { useUploads } from "./useUploads";
import { useWorker, type WorkerHook } from "./useWorker";

const SIDEBAR_KEY = "keepspace.sidebarCollapsed";
/** Narrow desktop / split-screen: the sidebar folds to its 60 px rail automatically. */
const NARROW_QUERY = "(max-width: 1179.98px)";
const matches = (q: string): boolean => typeof matchMedia === "function" && matchMedia(q).matches;
const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes("Files");
const errText = (err: unknown): string => (err instanceof ApiError ? `${err.code} · ${err.message}` : err instanceof Error ? err.message : String(err));
const isEditableTarget = (target: EventTarget | null): boolean => {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!el) return false;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  return el.closest("input, textarea, [contenteditable]:not([contenteditable='false'])") !== null;
};

export function App(): JSX.Element {
  const desktop = isTauriDesktop();
  const [selectedId, setSelectedId] = useState<string | null>(() => new URLSearchParams(location.search).get("space"));
  const [detail, setDetail] = useState<SpaceDetail | null>(null);
  const [demo, setDemo] = useState<SpaceDetail | null>(null);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pendingPairing, setPendingPairing] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(SIDEBAR_KEY) === "1");
  const [narrow, setNarrow] = useState(() => matches(NARROW_QUERY));
  /** User expanded the sidebar while the window is narrow (not persisted). */
  const [narrowOpen, setNarrowOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  /** Auto-select the newest space once per session; never retry ids that failed to open. */
  const autoSelectedRef = useRef(false);
  const failedIds = useRef(new Set<string>());
  const canLeaveRef = useRef<(() => boolean) | null>(null);
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const closeUpload = useCallback(() => setUploadFile(null), []);
  const closePairing = useCallback(() => setPairingOpen(false), []);

  const onJobFinished = useCallback((job: JobStatus) => {
    if (job.status === "COMPLETED") toast(`「${job.title}」${job.engine === "mock" ? "演示模型已生成" : "重建完成"}`, "success", 4500);
    else if (job.status === "FAILED") toast(`「${job.title}」重建失败：${job.error_message ?? job.error_code ?? ""}`, "error", 6000);
    const w = workerRef.current;
    if (!w) return;
    void w.refreshSpaces();
    // The viewed space may still be showing its progressive training preview (or the previous
    // model): refetch so the new reconstruction hot-swaps into the viewport.
    if (job.status === "COMPLETED" && job.space_id === selectedRef.current) {
      w.api.getSpace(job.space_id).then((next) => {
        if (selectedRef.current === next.id) setDetail(next);
      }, () => undefined);
    }
  }, []);
  const worker = useWorker(onJobFinished);
  const workerRef = useRef<WorkerHook | null>(null);
  workerRef.current = worker;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const { api, conn } = worker;
  const online = conn === "online";
  const uploads = useUploads(api);
  type Capture = { capture_id: string; title: string; engine: EngineName };
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [reviewFolders,setReviewFolders] = useState<string[]>([]);
  const [captureRefresh, refreshCaptures] = useState(0);
  useEffect(() => {
    if (!online) { setCaptures([]); setReviewFolders([]); return; }
    let alive = true;
    const reload = () => api.request<{ captures: Capture[]; recovery_folders?:string[] }>("/api/captures").then(r => {
      if (alive && Array.isArray(r?.captures)) setCaptures(r.captures);
      if (alive) setReviewFolders(r.recovery_folders ?? []);
    }, () => undefined);
    void reload();
    const timer = window.setInterval(() => !document.hidden && void reload(), 20000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [api, online, captureRefresh, worker.jobs.length, worker.jobs.filter(j => j.status === "FAILED" || j.status === "CANCELLED").length]);
  const purgeCapture = async (id:string) => {
    const item = captures.find(c => c.capture_id === id);
    if (!item || !window.confirm(`永久删除「${item.title}」的待恢复原片？此操作无法撤销。`)) return;
    try {
      await api.request("/api/captures/" + encodeURIComponent(id), {method:"DELETE",timeoutMs:120000});
      setCaptures(prev=>prev.filter(c=>c.capture_id!==id));
    } catch (error) { toast(errText(error),"error"); }
  };
  const retryCapture = async (id: string, engine: string) => {
    if (!online || !worker.engines.some(e => e === engine)) {
      toast("该引擎暂不可用，请检查电脑配置或选择其他方式", "warn");
      return;
    }
    if (engine === "mock" && !window.confirm("演示模式只会生成示例模型。要保留原片并生成演示吗？")) return;
    if (engine === "gsplat" &&
        !window.confirm("重试将发送抽帧图片和稀疏点云到 Colab，并使用云端 GPU 配额。继续？")) return;
    try {
      await api.request("/api/captures/" + encodeURIComponent(id) + "/retry", { method: "POST", json: {engine}, timeoutMs: 120000 });
      setCaptures(prev => prev.filter(c => c.capture_id !== id));
      await worker.refreshJobs();
    } catch (err) { toast(errText(err), "error"); }
  };
  const demoActive = !online && demo !== null;

  // Tauri v2 desktop hardening: reveal window after first paint, suppress browser chrome
  // gestures (context menu outside text inputs, Ctrl+zoom, F5 reload), and bridge tray events.
  useEffect(() => {
    if (!desktop) return;
    const rafId = window.requestAnimationFrame(() => notifyDesktopReady());
    const onContextMenu = (e: MouseEvent): void => {
      if (!isEditableTarget(e.target)) e.preventDefault();
    };
    const onWheel = (e: WheelEvent): void => {
      if (e.ctrlKey) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "F5") {
        e.preventDefault();
        return;
      }
      if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod) {
        const k = e.key.toLowerCase();
        if (
          k === "r" || k === "p" || k === "f"
          || e.key === "+" || e.key === "-" || e.key === "=" || e.key === "_"
          || e.code === "Equal" || e.code === "Minus" || e.code === "NumpadAdd" || e.code === "NumpadSubtract"
        ) {
          e.preventDefault();
        }
      }
    };
    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    const requestPairing = (): void => {
      if (workerRef.current?.pairing) {
        setPendingPairing(false);
        setPairingOpen(true);
      } else {
        setPendingPairing(true);
        toast("节点尚未就绪，启动后将自动打开配对窗口", "info");
      }
    };
    const w = window as unknown as { __KS_OPEN_PAIRING__?: boolean };
    if (w.__KS_OPEN_PAIRING__) {
      delete w.__KS_OPEN_PAIRING__;
      requestPairing();
    }
    const offPairing = onDesktopOpenPairing(() => {
      delete w.__KS_OPEN_PAIRING__;
      requestPairing();
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      offPairing();
    };
  }, [desktop]);

  // Open PairingModal automatically once Worker pairing info arrives for a cold-start tray click.
  useEffect(() => {
    if (pendingPairing && worker.pairing) {
      setPendingPairing(false);
      setPairingOpen(true);
    }
  }, [pendingPairing, worker.pairing]);

  // Leave demo once a real Worker shows up.
  useEffect(() => {
    if (online && demo) {
      setDemo(null);
      setSelectedId(null);
    }
  }, [online, demo]);

  // Auto-select the newest space when nothing is selected — once, skipping ids that failed
  // (a broken manifest used to bounce null → spaces[0] → error → null … forever).
  useEffect(() => {
    if (!online || selectedId || autoSelectedRef.current) return;
    const first = worker.spaces.find((s) => !failedIds.current.has(s.id));
    if (!first) return;
    autoSelectedRef.current = true;
    setSelectedId(first.id);
  }, [online, selectedId, worker.spaces]);

  // Fetch the full manifest for the selected space.
  useEffect(() => {
    if (!online || !selectedId) return;
    let alive = true;
    api.getSpace(selectedId).then(
      (d) => {
        if (!alive) return;
        failedIds.current.delete(d.id);
        setDetail(d);
      },
      (err) => {
        if (!alive) return;
        failedIds.current.add(selectedId);
        toast(`无法打开空间：${errText(err)}`, "error");
        setSelectedId(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [api, online, selectedId]);

  const currentSummary = worker.spaces.find(s => s.id === selectedId);
  useEffect(() => {
    if (!online || !detail || detail.id !== selectedId || currentSummary?.revision === undefined ||
        (currentSummary.revision <= (detail.revision ?? 0) &&
          (!currentSummary.snapshot_id || currentSummary.snapshot_id === detail.snapshot_id))) return;
    let live = true;
    api.getSpace(detail.id).then(d => {
      if (live) setDetail(prev => prev === detail && prev.id === d.id && prev.snapshot_id !== d.snapshot_id ? d : prev);
    }, () => undefined);
    return () => { live = false; };
  }, [api, online, selectedId, detail, currentSummary?.revision, currentSummary?.snapshot_id]);

  // Mirror the selection in `?space=` (shareable / reload-safe) without adding history entries.
  useEffect(() => {
    if (!online) return;
    const url = new URL(window.location.href);
    if (selectedId) url.searchParams.set("space", selectedId);
    else url.searchParams.delete("space");
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  }, [online, selectedId]);

  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(NARROW_QUERY);
    const onChange = (): void => {
      setNarrow(mq.matches);
      setNarrowOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Window-wide video drop. Always swallow file drops (the browser would otherwise navigate
  // away to the video); show the veil and accept only while the node is online.
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const openUpload = useCallback((file: File): void => {
    if (!onlineRef.current) {
      toast("节点离线，暂时无法上传视频", "warn");
      return;
    }
    const reason = rejectVideo(file);
    if (reason) {
      toast(reason, "warn");
      return;
    }
    setUploadFile(file);
  }, []);

  useEffect(() => {
    let depth = 0;
    const resetDrag = (): void => {
      if (depth === 0) return;
      depth = 0;
      setDragging(false);
    };
    const onEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      if (onlineRef.current) setDragging(true);
    };
    const onOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = onlineRef.current ? "copy" : "none";
    };
    const onLeave = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return;
      const handled = e.defaultPrevented; // the sidebar drop zone took it already
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (handled) return;
      const file = e.dataTransfer?.files[0];
      if (!file) return;
      openUpload(file);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    window.addEventListener("pointermove", resetDrag, { passive: true });
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
      window.removeEventListener("pointermove", resetDrag);
    };
  }, [openUpload]);

  const enterDemo = async (): Promise<void> => {
    try {
      const d = await loadDemoSpace();
      setDemo(d);
      setSelectedId(d.id);
      toast("演示模式：修改只保存在当前页面中", "info", 4200);
    } catch (err) {
      toast(`无法加载演示空间：${errText(err)}`, "error");
    }
  };

  const space = demoActive ? demo : online && detail?.id === selectedId ? detail : null;
  // Selected but its manifest is still being fetched: show a loading veil, not the empty stage.
  const loadingSpaceId = !space && online && selectedId ? selectedId : null;
  const spaces = demoActive && demo ? [summaryFromDetail(demo)] : online ? worker.spaces : [];

  const splatUrl = ((): string | null => {
    if (!space) return null;
    const url = demoActive ? space.urls.splat : api.url(space.urls.splat);
    if (!url) return null;
    // Cache-bust after re-reconstruction / preview → HD export (same path, new content).
    const v = encodeURIComponent(space.model_version ?? `${space.reconstruction.created_at}~${space.reconstruction.splat_count}`);
    return `${url}${url.includes("?") ? "&" : "?"}v=${v}`;
  })();
  const audioUrl = space ? (demoActive ? space.urls.ambient_audio : api.url(space.urls.ambient_audio)) : null;

  const photoUrl = useCallback(
    (path: string) => (space ? (demoActive ? new URL(path, new URL("./demo/", location.href)).href : api.vaultFile(space.id, path)) : path),
    [api, demoActive, space],
  );

  const updateSpace = (next: SpaceDetail): void => {
    if (demoActive) setDemo(next);
    else if (selectedRef.current === next.id) setDetail(next);
  };

  const savePins = async (pins: MemoryPin[], base?: MemoryPin, reposition?: string, draftFrame?: string): Promise<void> => {
    if (!space) return;
    if (demoActive) return updateSpace({ ...space, pins });
    try {
      const original = base ? { ...space, pins: [...space.pins.filter(pin => pin.id !== base.id),base] } : space;
      const saved = await api.savePins(original, pins, reposition, draftFrame);
      updateSpace(saved);
      if (saved.pins.some(pin => pin.id.startsWith("conflict_") && !pins.some(p => p.id === pin.id)))
        toast("同一锚点有其他修改，已保留冲突副本", "warn");
      void worker.refreshSpaces();
    } catch (err) {
      throw new Error(err instanceof ApiError && err.code === "ERR_PIN_LIMIT_EXCEEDED" ? "已达到单空间 100 个锚点上限" : errText(err));
    }
  };

  const uploadPhoto = async (file: File): Promise<string> => {
    if (!space || demoActive) throw new Error("演示模式下无法上传照片");
    return (await api.uploadAttachment(space.id, file)).path;
  };

  const setDefaultView = async (camera: CameraPose): Promise<void> => {
    if (!space) return;
    if (demoActive) return updateSpace({ ...space, initial_camera: camera });
    updateSpace(await api.patchSpace(space.id, { base_revision: space.revision, initial_camera: camera }));
  };

  const renameSpace = async ({ title, locationName, base_revision }: SpaceEdit): Promise<void> => {
    if (!space || demoActive) throw new Error("read-only");
    const loc = locationName === undefined ? undefined :
      { name:locationName || null,lat:space.location?.lat ?? null,lng:space.location?.lng ?? null };
    try {
      updateSpace(await api.patchSpace(space.id, { base_revision, title, location: loc }));
      void worker.refreshSpaces();
      toast("空间信息已更新", "success");
    } catch (err) {
      toast(`保存失败：${errText(err)}`, "error", 5000);
      throw err;
    }
  };

  const deleteSpace = async (purgeOriginal: boolean): Promise<void> => {
    if (!space || demoActive) return;
    const { id, title } = space;
    try {
      await api.deleteSpace(id,purgeOriginal);
    } catch (err) {
      if (err instanceof ApiError && err.code === "ERR_SPACE_BUSY") {
        toast(`「${title}」还有正在进行的重建任务，完成或取消后才能删除`, "warn", 5500);
      } else {
        toast(`删除失败：${errText(err)}`, "error", 5000);
      }
      return;
    }
    refreshCaptures(n=>n+1);
    toast(`已移除「${title}」${space.has_raw_video && !purgeOriginal ? "，原片已保留" : ""}`, "info", 4000);
    if (selectedRef.current === id) {
      const next = worker.spaces.find((s) => s.id !== id && !failedIds.current.has(s.id));
      setDetail(null);
      setSelectedId(next?.id ?? null);
    }
    void worker.refreshSpaces();
  };

  const reconstruct = async (req: ReconstructRequest): Promise<void> => {
    if (!space) return;
    try {
      await api.reconstruct(space.id, req);
      toast("已加入重建队列，完成后自动替换模型", "success");
      void worker.refreshJobs();
    } catch (err) {
      toast(`重算失败：${errText(err)}`, "error", 5000);
      throw err;
    }
  };

  const startUpload = async (file: File, meta: UploadMeta): Promise<void> => {
    const res = await uploads.start(file, meta);
    if (res === "failed") {
      toast("上传未确认，请保留原片并查看任务详情", "warn", 5000);
      refreshCaptures(n => n + 1);
    }
    else if (res !== "cancelled" && res !== "duplicate") {
      const confirmation = uploadConfirmation(res, meta.engine);
      toast(confirmation.message, confirmation.warning ? "warn" : "success", confirmation.warning ? 6000 : 3500);
      if (confirmation.warning) refreshCaptures(n => n + 1);
      if (res.status === "COMPLETED") void worker.refreshSpaces();
      void worker.refreshJobs();
    }
  };

  const cancelJob = async (id: string): Promise<void> => {
    try {
      await api.cancelJob(id);
      toast("任务已终止", "info");
      await worker.refreshJobs();
    } catch (err) {
      toast(`取消失败：${errText(err)}`, "error");
    }
  };

  const selectSpace = useCallback((id: string): void => {
    if (id === selectedRef.current) {
      if (narrowRef.current) setNarrowOpen(false);
      return;
    }
    if (canLeaveRef.current && !canLeaveRef.current()) return;
    setSelectedId(id);
    if (narrowRef.current) setNarrowOpen(false);
  }, []);

  const sidebarCollapsed = narrow ? !narrowOpen : collapsed;
  const sidebarOverlay = narrow && narrowOpen;

  const overlay = !online && !demoActive ? (
    <OfflinePanel
      conn={conn}
      error={worker.connError}
      baseUrl={api.baseUrl}
      desktop={desktop}
      desktopState={worker.desktopState}
      onRetry={() => void worker.connect()}
      onRestartWorker={desktop ? () => void worker.restartWorker() : undefined}
      onDemo={() => void enterDemo()}
      onToken={(t) => void worker.submitToken(t)}
      onChangeBase={(url) => void worker.changeBase(url)}
    />
  ) : null;

  const consoleView = (
    <div class={`ks-console${sidebarCollapsed ? " is-collapsed" : ""}${sidebarOverlay ? " is-narrow-open" : ""}`}>
      {sidebarOverlay && (
        <div class="ks-sidebar-scrim" aria-hidden="true" onClick={() => setNarrowOpen(false)} />
      )}
      <Sidebar
        collapsed={sidebarCollapsed}
        overlay={sidebarOverlay}
        onToggle={() => {
          if (narrow) return setNarrowOpen(!narrowOpen);
          localStorage.setItem(SIDEBAR_KEY, collapsed ? "0" : "1");
          setCollapsed(!collapsed);
        }}
        conn={conn}
        demo={demoActive}
        mockMode={worker.pairing?.mock_mode ?? worker.health?.mock_mode ?? false}
        pairing={online ? worker.pairing : null}
        spaces={spaces}
        spacesLoaded={demoActive || worker.spacesLoaded || !online}
        selectedId={selectedId}
        jobs={online ? worker.jobs : []}
        uploads={uploads.items}
        resolveUrl={(path) => (demoActive ? path : api.url(path))}
        onSelect={selectSpace}
        onOpenPairing={() => setPairingOpen(true)}
        captures={captures}
        engines={online ? worker.engines : []}
        reviewFolders={reviewFolders}
        onPurgeCapture={purgeCapture}
        onRetryCapture={retryCapture}
        onCancelJob={cancelJob}
        onCancelUpload={uploads.cancel}
        onDismissUpload={uploads.dismiss}
        onPickVideo={openUpload}
      />
      <Workspace
        space={space}
        loadingSpaceId={loadingSpaceId}
        splatUrl={splatUrl}
        audioUrl={audioUrl}
        canWrite={online}
        canReconstruct={online}
        demo={demoActive}
        engines={online ? worker.engines : []}
        defaultEngine={worker.pairing?.engine ?? null}
        overlay={overlay}
        canLeaveRef={canLeaveRef}
        photoUrl={photoUrl}
        onSavePins={savePins}
        onUploadPhoto={uploadPhoto}
        onSetDefaultView={setDefaultView}
        onReconstruct={reconstruct}
        presets={worker.pairing?.presets}
        versionsApi={api}
        onRestore={updated => { updateSpace(updated); void worker.refreshSpaces(); }}
        onRenameSpace={renameSpace}
        onDeleteSpace={deleteSpace}
      />
      {uploadFile && (
        <UploadDialog
          key={`${uploadFile.name}:${uploadFile.size}:${uploadFile.lastModified}`}
          file={uploadFile}
          engines={online ? worker.engines : []}
          defaultEngine={worker.pairing?.engine === "mock" ? null : worker.pairing?.engine ?? null}
          onCancel={closeUpload}
          onConfirm={(meta) => {
            if (!online || !meta.engine || !worker.engines.includes(meta.engine)) {
              toast("该引擎暂不可用，请检查电脑配置或选择其他方式", "warn");
              return;
            }
            if (meta.engine === "mock" && !window.confirm("电脑目前仅提供演示。上传后会保存原片并生成示例模型，无法还原视频中的真实空间。继续吗？")) return;
            const f = uploadFile;
            setUploadFile(null);
            void startUpload(f, meta);
          }}
        />
      )}
      {pairingOpen && worker.pairing && (
        <PairingModal
          info={worker.pairing}
          api={api}
          onRefreshPairing={worker.refreshPairing}
          onClose={closePairing}
        />
      )}
      {dragging && online && (
        <div class="ks-dropveil" aria-hidden="true">
          <div class="ks-dropveil__card">
            <span class="ks-dropzone__icon"><Icon name="upload" size={22} /></span>
            <b>松开即可上传视频</b>
            <small>MP4 / MOV · ≤180 秒 · 上传后自动开始重建</small>
          </div>
        </div>
      )}
    </div>
  );

  if (desktop) {
    return (
      <div class="ks-desktop-shell">
        <Titlebar />
        {consoleView}
      </div>
    );
  }

  return consoleView;
}
