/**
 * Embedded pure-canvas mode (`?embed=1` and the offline single-file `embed.html`).
 * Full-bleed #0B0B0C canvas, zero chrome, driven entirely by keepspace-bridge/v1.
 * 嵌入式纯画布模式：无任何桌面 UI，完全由 bridge 消息驱动；支持分片流式加载与卸载销毁钩子。
 */
import { HostBridge } from "../bridge/hostBridge";
import {
  BRIDGE_PROTOCOL,
  type CameraPose,
  type HostToViewerMessage,
  type LoadSpacePayload,
  type ViewerErrorCode,
} from "../bridge/protocol";
import { parseHostMessage } from "../bridge/validate";
import { decodeBase64QuantumInto, inputLimit, SUPPORTED_FORMATS } from "../viewer/splat/loadSplat";
import { ViewerEngine } from "../viewer/viewerEngine";
import "../styles/viewer.css";
import "../styles/embed.css";

export const VIEWER_VERSION = "1.0.0";

declare global {
  interface Window {
    /** Convenience hook for `injectJavaScript`: `window.KeepSpaceViewer.receive(raw)`. */
    KeepSpaceViewer?: { receive(raw: string | object): void; version: string; inspect(): ViewerInspection };
    __ksStreamStart?: (totalBytes: number, requestId?: string) => boolean;
    __ksStreamChunk?: (base64Slice: string, requestId?: string) => number;
    __ksStreamFinish?: (loadSpaceMsg: string | object) => Promise<boolean>;
    __ksStreamAbort?: (requestId?: string) => void;
    __ksSetSway?: (enabled: boolean) => boolean;
    /** Disposes the WebGL2 engine and releases GPU context immediately before WebView unmount. */
    __ksDispose?: () => void;
  }
}

/** Read-only viewer state for host diagnostics / QA (`KeepSpaceViewer.inspect()`). */
export interface ViewerInspection {
  hdr: boolean;
  swaying: boolean;
  intro: boolean;
  exposure: number;
  camera: CameraPose;
}

/** Stream assembler: base64 slices → one pre-sized Uint8Array (direct LUT decode, zero `atob()` peak). */
export class ChunkedReceiver {
  private buf: Uint8Array | null = null;
  private length = 0;
  /** Base64 chars left over when a slice length is not a multiple of 4. */
  private carry = "";
  private expected = 0;
  private owner?: string;

  get active(): boolean {
    return this.buf !== null;
  }

  get received(): number {
    return this.length;
  }

  owns(requestId?: string): boolean {
    return this.active && this.owner === requestId;
  }

  start(totalBytes: number, requestId?: string): void {
    if (requestId && (!Number.isSafeInteger(totalBytes) || totalBytes <= 0)) throw new Error("Invalid stream size");
    const size = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 1 << 20;
    if (size > inputLimit()) throw new Error("Mobile model too large");
    this.buf = new Uint8Array(size);
    this.owner = requestId;
    this.expected = requestId ? size : 0;
    this.length = 0;
    this.carry = "";
  }

  push(slice: string): number {
    if (!this.buf) throw new Error("__ksStreamChunk called before __ksStreamStart");
    let s = this.carry + (/[\s]/.test(slice) ? slice.replace(/\s+/g, "") : slice);
    const usable = s.length - (s.length % 4);
    this.carry = s.slice(usable);
    s = s.slice(0, usable);
    if (s.length === 0) return this.length;
    const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
    const added = (s.length >> 2) * 3 - pad;
    this.ensure(this.length + added);
    this.length = decodeBase64QuantumInto(s, this.buf!, this.length);
    return this.length;
  }

  /** Returns the assembled bytes (padding 2/3-char unpadded base64 tails cleanly) and resets. */
  finish(): Uint8Array {
    if (!this.buf) throw new Error("__ksStreamFinish called before __ksStreamStart");
    if (this.carry.length === 1) {
      throw new Error("base64 stream ended with 1 dangling char");
    }
    if (this.carry.length === 2 || this.carry.length === 3) {
      const padded = this.carry.length === 2 ? `${this.carry}==` : `${this.carry}=`;
      const added = this.carry.length === 2 ? 1 : 2;
      this.ensure(this.length + added);
      this.length = decodeBase64QuantumInto(padded, this.buf, this.length);
      this.carry = "";
    }
    if (this.expected && this.length !== this.expected) throw new Error("Incomplete model stream");
    const out = this.length === this.buf.byteLength ? this.buf : this.buf.subarray(0, this.length);
    this.reset();
    return out;
  }

  reset(): void {
    this.buf = null;
    this.owner = undefined;
    this.expected = 0;
    this.length = 0;
    this.carry = "";
  }

  private ensure(size: number): void {
    const buf = this.buf!;
    if (size <= buf.byteLength) return;
    if (this.expected) throw new Error("Model stream exceeds declared size");
    if (size > inputLimit()) throw new Error("Mobile model too large");
    const grown = new Uint8Array(Math.min(inputLimit(),Math.max(size, buf.byteLength * 2)));
    grown.set(buf.subarray(0, this.length));
    this.buf = grown;
  }
}

export function startEmbed(root: HTMLElement): void {
  document.documentElement.classList.add("ks-embed");
  root.innerHTML = "";
  const stage = document.createElement("div");
  stage.className = "ks-embed-stage";
  const loader = document.createElement("div");
  loader.className = "ks-embed-loader";
  loader.innerHTML = '<div class="ks-embed-loader__bar"></div>';
  root.append(stage, loader);
  const bar = loader.firstElementChild as HTMLDivElement;

  const postHost = (msg: Record<string, unknown>): void => {
    try {
      window.ReactNativeWebView?.postMessage(JSON.stringify(msg));
    } catch {
      /* host bridge unavailable */
    }
  };

  let pendingSpaceId = "";
  let activeRequestId: string | undefined;
  let hideTimer = 0;
  // Declared before `new ViewerEngine` to avoid TDZ crash when WebGL2 is unavailable synchronously.
  let bridge: HostBridge | null = null;
  const earlyErrors: Array<{ code: ViewerErrorCode; message: string; recoverable: boolean }> = [];
  const activeSpaceId = (): string => engine.loadedSpaceId ?? pendingSpaceId;

  const engine = new ViewerEngine(stage, {
    onLoadStart: () => {
      window.clearTimeout(hideTimer);
      hideTimer = 0;
      loader.classList.add("is-active");
      loader.classList.remove("is-indeterminate");
      bar.style.transform = "scaleX(0.04)";
    },
    onLoadProgress: (f, loaded, total, requestId) => {
      if (requestId !== activeRequestId) return;
      const clamped = f === null ? null : Math.max(0, Math.min(1, f));
      loader.classList.toggle("is-indeterminate", clamped === null);
      if (clamped !== null) bar.style.transform = `scaleX(${Math.max(0.04, clamped * 0.9)})`;
      postHost({
        ks_host: "load",
        requestId,
        loaded: typeof loaded === "number" ? loaded : (clamped ?? 0),
        total: total !== undefined ? total : (clamped !== null ? 1 : null),
        done: false,
        phase: "progress",
        ok: true,
      });
    },
    onLoaded: info => {
      const { requestId } = info;
      if (requestId !== activeRequestId) return;
      if (requestId) bridge?.post("MODEL_LOADED",{spaceId:info.spaceId, requestId});
    },
    onFirstFrame: info => {
      const { requestId } = info;
      if (requestId !== activeRequestId) return;
      loader.classList.remove("is-indeterminate");
      bar.style.transform = "scaleX(1)";
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        hideTimer = 0;
        loader.classList.remove("is-active");
      }, 350);
      if (requestId) bridge?.post("FIRST_FRAME",{spaceId:info.spaceId,requestId});
      postHost({ ks_host: "load", requestId, loaded: 1, total: 1, done: true, phase: "end", ok: true });
    },
    onSwayChange: (on) => postHost({ ks_host: "sway", ok: true, on }),
    onPinPlaced: (position, screenPoint) => bridge?.post("PIN_PLACED", { spaceId: activeSpaceId(), position, screenPoint }),
    onPinSelected: (pin) => bridge?.post("PIN_SELECTED", { spaceId: activeSpaceId(), pinId: pin.id, pin }),
    onError: (code, message, recoverable, requestId) => {
      if (requestId && requestId !== activeRequestId) return;
      if (code === "ERR_LOAD_FAILED") {
        window.clearTimeout(hideTimer);
        hideTimer = 0;
        loader.classList.remove("is-active", "is-indeterminate");
      }
      if (bridge) bridge.post("ERROR", { code, message, recoverable, requestId });
      else earlyErrors.push({ code, message, recoverable });
    },
  });

  const stream = new ChunkedReceiver();
  let streamUpdate: LoadSpacePayload | null = null;

  const handle = (msg: HostToViewerMessage): void => {
    switch (msg.type) {
      case "LOAD_SPACE":
        if (msg.payload.requestId && stream.owns(msg.payload.requestId) && !msg.payload.splatBase64) {
          // New pins for this model must not discard the partially received bytes.
          streamUpdate = msg.payload;
          break;
        }
        stream.reset();
        streamUpdate = null;
        pendingSpaceId = msg.payload.spaceId;
        activeRequestId = msg.payload.requestId;
        void engine.loadSpace(msg.payload);
        break;
      case "TOGGLE_AUDIO":
        void engine.toggleAudio(msg.payload.muted, msg.payload.volume);
        break;
      case "SET_MODE":
        engine.setMode(msg.payload.mode, msg.payload.resetCamera === true);
        break;
      case "CAMERA_SAVE_DEFAULT": {
        const camera = engine.getCameraPose();
        engine.setInitialCamera(camera);
        const sid = activeSpaceId();
        const payload = msg.payload.requestId !== undefined
          ? { spaceId: sid, camera, requestId: msg.payload.requestId }
          : { spaceId: sid, camera };
        bridge?.post("CAMERA_SAVE_DEFAULT", payload);
        break;
      }
    }
  };

  bridge = new HostBridge(handle, (reason) =>
    bridge?.post("ERROR", { code: "ERR_INVALID_MESSAGE", message: reason, recoverable: true }),
  );

  window.KeepSpaceViewer = {
    version: VIEWER_VERSION,
    receive: (raw) => window.dispatchEvent(new MessageEvent("message", { data: raw })),
    inspect: () => ({ hdr: engine.hdrActive, swaying: engine.isSwaying, intro: engine.introActive, exposure: engine.exposure, camera: engine.peekCameraPose() }),
  };

  window.__ksSetSway = (enabled) => {
    engine.setSway(enabled === true);
    return engine.isSwaying;
  };

  window.__ksDispose = () => {
    window.clearTimeout(hideTimer);
    hideTimer = 0;
    stream.reset();
    bridge?.dispose();
    engine.dispose();
  };

  const streamError = (message: string): Error => {
    stream.reset();
    streamUpdate = null;
    bridge?.post("ERROR", { code: "ERR_INVALID_MESSAGE", message, recoverable: true });
    return new Error(message);
  };
  window.__ksStreamStart = (totalBytes, requestId) => {
    if (requestId && activeRequestId && requestId !== activeRequestId) return false;
    try {
      stream.start(totalBytes, requestId);
      streamUpdate = null;
      return true;
    } catch (err) {
      throw streamError(`__ksStreamStart: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  window.__ksStreamChunk = (slice, requestId) => {
    if (stream.active && !stream.owns(requestId)) return -1;
    try {
      return stream.push(String(slice));
    } catch (err) {
      throw streamError(`__ksStreamChunk: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  window.__ksStreamAbort = (requestId) => {
    if (!stream.owns(requestId)) return;
    stream.reset();
    streamUpdate = null;
  };
  window.__ksStreamFinish = async (loadSpaceMsg) => {
    if (!stream.active) throw streamError("__ksStreamFinish called before __ksStreamStart");
    let raw: unknown = loadSpaceMsg;
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw);
      } catch {
        throw streamError("__ksStreamFinish: loadSpaceMsg is not valid JSON");
      }
    }
    const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const envelope = "payload" in obj && "type" in obj ? obj : { protocol: BRIDGE_PROTOCOL, type: "LOAD_SPACE", payload: obj, timestamp: Date.now() };
    const payload = { ...((envelope.payload ?? {}) as Record<string, unknown>) };
    delete payload.splatBase64;
    if (typeof payload.splatUrl !== "string" || payload.splatUrl.length === 0) {
      payload.splatUrl = `stream://${typeof payload.spaceId === "string" ? payload.spaceId : "space"}`;
    }
    const parsed = parseHostMessage({ ...envelope, payload });
    if (!parsed.ok) throw streamError(`__ksStreamFinish: ${parsed.reason}`);
    if (parsed.message.type !== "LOAD_SPACE") throw streamError("__ksStreamFinish expects a LOAD_SPACE message");
    const target = parsed.message.payload;
    if (!stream.owns() && !stream.owns(target.requestId)) return false;
    const latest = streamUpdate && streamUpdate.spaceId === target.spaceId &&
      streamUpdate.splatUrl === target.splatUrl && streamUpdate.coordinateFrame === target.coordinateFrame
      ? streamUpdate : target;
    streamUpdate = null;
    let bytes: Uint8Array;
    try {
      bytes = stream.finish();
    } catch (err) {
      throw streamError(`__ksStreamFinish: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bytes.byteLength === 0) throw streamError("__ksStreamFinish: no bytes received");
    pendingSpaceId = latest.spaceId;
    activeRequestId = latest.requestId;
    await engine.loadSpace({ ...latest, splatBytes: bytes }, { rethrow: true });
    return true;
  };

  bridge.post("READY", { version: VIEWER_VERSION, embed: true, webgl2: engine.webgl2, formats: SUPPORTED_FORMATS });
  for (const err of earlyErrors) bridge.post("ERROR", err);
  earlyErrors.length = 0;

  void standaloneBoot(engine);
}

async function standaloneBoot(engine: ViewerEngine): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const splat = params.get("splat");
  const demo = params.has("demo");
  if (!splat && !demo) return;
  const payload: LoadSpacePayload = {
    spaceId: "standalone",
    splatUrl: splat ?? "./demo/scene.ply",
    initialCamera: { position: [0, 0, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 50 },
    pins: [],
  };
  if (demo) {
    try {
      const m = (await (await fetch("./demo/manifest.json")).json()) as {
        id: string;
        initial_camera: LoadSpacePayload["initialCamera"];
        pins: LoadSpacePayload["pins"];
      };
      payload.spaceId = m.id;
      payload.initialCamera = m.initial_camera;
      payload.pins = m.pins;
    } catch {
      /* fall back to auto-framed camera */
    }
  }
  const mode = params.get("mode");
  await engine.loadSpace(payload);
  if (mode === "pin" || mode === "clean" || mode === "orbit") engine.setMode(mode);
}
