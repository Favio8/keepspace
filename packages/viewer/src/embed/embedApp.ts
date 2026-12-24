/**
 * Embedded pure-canvas mode (`?embed=1` and the offline single-file `embed.html`).
 * Full-bleed #0B0B0C canvas, zero chrome, driven entirely by keepspace-bridge/v1.
 * 嵌入式纯画布模式：无任何桌面 UI，完全由 bridge 消息驱动。
 */
import { HostBridge } from "../bridge/hostBridge";
import { BRIDGE_PROTOCOL, type CameraPose, type HostToViewerMessage, type LoadSpacePayload } from "../bridge/protocol";
import { parseHostMessage } from "../bridge/validate";
import { SUPPORTED_FORMATS } from "../viewer/splat/loadSplat";
import { ViewerEngine } from "../viewer/viewerEngine";
import "../styles/viewer.css";
import "../styles/embed.css";

export const VIEWER_VERSION = "1.0.0";

declare global {
  interface Window {
    /** Convenience hook for `injectJavaScript`: `window.KeepSpaceViewer.receive(raw)`. */
    KeepSpaceViewer?: { receive(raw: string | object): void; version: string; inspect(): ViewerInspection };
    /**
     * Chunked binary receiver (offline Android WebView): avoids one giant postMessage string.
     *   __ksStreamStart(totalBytes)            → allocate one Uint8Array of the decoded size
     *   __ksStreamChunk(base64Slice)           → decode & append (any length; returns bytes so far)
     *   __ksStreamFinish(loadSpaceMsg)         → LOAD_SPACE (full bridge message or bare payload,
     *                                            JSON string or object, no splatBase64) using
     *                                            the assembled bytes as the splat binary
     *   __ksStreamAbort()                      → drop a partial stream
     */
    __ksStreamStart?: (totalBytes: number) => boolean;
    __ksStreamChunk?: (base64Slice: string) => number;
    __ksStreamFinish?: (loadSpaceMsg: string | object) => Promise<boolean>;
    __ksStreamAbort?: () => void;
    /**
     * Volumetric sway toggle for the host (outside keepspace-bridge/v1, like `__ksStream*`):
     *   __ksSetSway(true | false) → returns whether sway is now running. Any drag / pinch / wheel
     *   or SET_MODE pin switches it off again; there is no bridge message for it.
     */
    __ksSetSway?: (enabled: boolean) => boolean;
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

/** Stream assembler: base64 slices → one pre-sized Uint8Array (grows only if the host lied). */
export class ChunkedReceiver {
  private buf: Uint8Array | null = null;
  private length = 0;
  /** Base64 chars left over when a slice length is not a multiple of 4. */
  private carry = "";

  get active(): boolean {
    return this.buf !== null;
  }

  get received(): number {
    return this.length;
  }

  start(totalBytes: number): void {
    const size = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 1 << 20;
    this.buf = new Uint8Array(size);
    this.length = 0;
    this.carry = "";
  }

  push(slice: string): number {
    if (!this.buf) throw new Error("__ksStreamChunk called before __ksStreamStart");
    let s = this.carry + (/[\s]/.test(slice) ? slice.replace(/\s+/g, "") : slice);
    // Only consume complete 4-char base64 quanta so a split `==` padding across chunk
    // boundaries carries into `this.carry` until the quantum completes or `finish()` runs.
    const usable = s.length - (s.length % 4);
    this.carry = s.slice(usable);
    s = s.slice(0, usable);
    if (s.length === 0) return this.length;
    const bin = atob(s);
    this.ensure(this.length + bin.length);
    const buf = this.buf!;
    let o = this.length;
    for (let i = 0; i < bin.length; i++) buf[o++] = bin.charCodeAt(i);
    this.length = o;
    return this.length;
  }

  /** Returns the assembled bytes (zero-copy when the declared size was exact) and resets. */
  finish(): Uint8Array {
    if (!this.buf) throw new Error("__ksStreamFinish called before __ksStreamStart");
    if (this.carry.length > 0) throw new Error(`base64 stream ended with ${this.carry.length} dangling chars`);
    const out = this.length === this.buf.byteLength ? this.buf : this.buf.subarray(0, this.length);
    this.reset();
    return out;
  }

  reset(): void {
    this.buf = null;
    this.length = 0;
    this.carry = "";
  }

  private ensure(size: number): void {
    const buf = this.buf!;
    if (size <= buf.byteLength) return;
    const grown = new Uint8Array(Math.max(size, buf.byteLength * 2));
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

  let spaceId = "";
  let hideTimer = 0;
  const engine = new ViewerEngine(stage, {
    onLoadStart: () => {
      window.clearTimeout(hideTimer);
      hideTimer = 0;
      loader.classList.add("is-active");
      loader.classList.remove("is-indeterminate");
      bar.style.transform = "scaleX(0.04)";
    },
    onLoadProgress: (f, loaded, total) => {
      const clamped = f === null ? null : Math.max(0, Math.min(1, f));
      // Unknown total (no Content-Length / chunked stream): sweep instead of a frozen bar.
      loader.classList.toggle("is-indeterminate", clamped === null);
      if (clamped !== null) bar.style.transform = `scaleX(${Math.max(0.04, clamped * 0.9)})`;
      postHost({
        ks_host: "load",
        loaded: typeof loaded === "number" ? loaded : (clamped ?? 0),
        total: total !== undefined ? total : (clamped !== null ? 1 : null),
        done: false,
        phase: "progress",
        ok: true,
      });
    },
    onLoaded: () => {
      loader.classList.remove("is-indeterminate");
      bar.style.transform = "scaleX(1)";
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        hideTimer = 0;
        loader.classList.remove("is-active");
      }, 350);
      postHost({ ks_host: "load", loaded: 1, total: 1, done: true, phase: "end", ok: true });
    },
    onSwayChange: (on) => postHost({ ks_host: "sway", ok: true, on }),
    onPinPlaced: (position, screenPoint) => bridge.post("PIN_PLACED", { spaceId, position, screenPoint }),
    onPinSelected: (pin) => bridge.post("PIN_SELECTED", { spaceId, pinId: pin.id, pin }),
    onError: (code, message, recoverable) => {
      if (code === "ERR_LOAD_FAILED") {
        window.clearTimeout(hideTimer);
        hideTimer = 0;
        loader.classList.remove("is-active", "is-indeterminate");
      }
      bridge.post("ERROR", { code, message, recoverable });
    },
  });

  const stream = new ChunkedReceiver();

  const handle = (msg: HostToViewerMessage): void => {
    switch (msg.type) {
      case "LOAD_SPACE":
        stream.reset();
        spaceId = msg.payload.spaceId;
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
        const payload = msg.payload.requestId !== undefined
          ? { spaceId, camera, requestId: msg.payload.requestId }
          : { spaceId, camera };
        bridge.post("CAMERA_SAVE_DEFAULT", payload);
        break;
      }
    }
  };

  const bridge = new HostBridge(handle, (reason) =>
    bridge.post("ERROR", { code: "ERR_INVALID_MESSAGE", message: reason, recoverable: true }),
  );

  window.KeepSpaceViewer = {
    version: VIEWER_VERSION,
    receive: (raw) => window.dispatchEvent(new MessageEvent("message", { data: raw })),
    // Reads the rig directly (never lands a running intro the way getCameraPose() does).
    inspect: () => ({ hdr: engine.hdrActive, swaying: engine.isSwaying, intro: engine.introActive, exposure: engine.exposure, camera: engine.peekCameraPose() }),
  };

  window.__ksSetSway = (enabled) => {
    engine.setSway(enabled === true);
    return engine.isSwaying;
  };

  // ---- chunked binary receiver (in addition to the standard LOAD_SPACE path) ----
  const streamError = (message: string): Error => {
    stream.reset();
    bridge.post("ERROR", { code: "ERR_INVALID_MESSAGE", message, recoverable: true });
    return new Error(message);
  };
  window.__ksStreamStart = (totalBytes) => {
    try {
      stream.start(totalBytes);
      return true;
    } catch (err) {
      throw streamError(`__ksStreamStart: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  window.__ksStreamChunk = (slice) => {
    try {
      return stream.push(String(slice));
    } catch (err) {
      throw streamError(`__ksStreamChunk: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  window.__ksStreamAbort = () => stream.reset();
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
    // Accept a full bridge message or a bare LoadSpacePayload.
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
    let bytes: Uint8Array;
    try {
      bytes = stream.finish();
    } catch (err) {
      throw streamError(`__ksStreamFinish: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (bytes.byteLength === 0) throw streamError("__ksStreamFinish: no bytes received");
    spaceId = parsed.message.payload.spaceId;
    await engine.loadSpace({ ...parsed.message.payload, splatBytes: bytes }, { rethrow: true });
    return true;
  };

  bridge.post("READY", { version: VIEWER_VERSION, embed: true, webgl2: engine.webgl2, formats: SUPPORTED_FORMATS });

  // Standalone QA: `embed.html?splat=<url>` or `index.html?embed=1&demo=1` when no host is attached.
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
