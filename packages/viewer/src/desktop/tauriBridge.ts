/**
 * Zero-dependency bridge to the Tauri v2 desktop host via `window.__TAURI_INTERNALS__`.
 * Safe no-op in regular browsers; never imported by `embedApp.ts` so `embed.html` stays clean.
 * 零依赖 Tauri v2 桌面桥接层：普通浏览器下自动降级为无操作。
 */

interface TauriInternals {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  transformCallback?: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

interface TauriWindow {
  __TAURI_INTERNALS__?: TauriInternals;
}

export type DesktopWorkerStatus = "starting" | "ready" | "error";

export interface DesktopWorkerState {
  status: DesktopWorkerStatus;
  message?: string;
  port?: number;
}

function parseDesktopWorkerState(raw: unknown): DesktopWorkerState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.status !== "starting" && obj.status !== "ready" && obj.status !== "error") return null;
  const out: DesktopWorkerState = { status: obj.status };
  if (typeof obj.message === "string" && obj.message.length > 0) out.message = obj.message;
  if (typeof obj.port === "number" && Number.isFinite(obj.port) && obj.port > 0) out.port = obj.port;
  return out;
}

/** True only when running inside a Tauri v2 webview with the IPC invoke bridge injected. */
export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as TauriWindow).__TAURI_INTERNALS__?.invoke === "function";
}

/** Invokes a Rust Tauri command; returns `null` when not running inside Tauri desktop. */
export async function invokeDesktop<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  const invoke = (window as unknown as { __TAURI_INTERNALS__: Required<TauriInternals> }).__TAURI_INTERNALS__.invoke;
  return await invoke<T>(cmd, args ?? {});
}

/** Notifies the Rust host after first paint so the hidden window can reveal with zero white flash. */
export function notifyDesktopReady(): void {
  void invokeDesktop("desktop_window_ready").catch(() => undefined);
}

/** Queries the Worker base URL managed by the Tauri desktop host (honours custom `.env` PORT). */
export async function getDesktopWorkerUrl(): Promise<string | null> {
  try {
    const url = await invokeDesktop<string>("desktop_worker_url");
    if (typeof url !== "string") return null;
    const trimmed = url.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

export function minimizeDesktopWindow(): void {
  void invokeDesktop("desktop_window_minimize").catch(() => undefined);
}

export async function toggleMaximizeDesktopWindow(): Promise<boolean> {
  try {
    return Boolean(await invokeDesktop<boolean>("desktop_window_toggle_maximize"));
  } catch {
    return false;
  }
}

export async function isDesktopWindowMaximized(): Promise<boolean> {
  try {
    return Boolean(await invokeDesktop<boolean>("desktop_window_is_maximized"));
  } catch {
    return false;
  }
}

/** Hides the desktop window to the system tray (right-click tray icon to exit completely). */
export function hideDesktopWindow(): void {
  void invokeDesktop("desktop_window_hide").catch(() => undefined);
}

export function startDesktopWindowDragging(): void {
  void invokeDesktop("desktop_window_start_dragging").catch(() => undefined);
}

/** Queries the current managed Worker lifecycle state from the Tauri desktop host. */
export async function desktopWorkerState(): Promise<DesktopWorkerState | null> {
  try {
    const raw = await invokeDesktop<unknown>("desktop_worker_state");
    return parseDesktopWorkerState(raw);
  } catch {
    return null;
  }
}

/** Requests the Tauri desktop host to restart its managed Worker process. */
export async function desktopRestartWorker(): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  await invokeDesktop("desktop_restart_worker");
  return true;
}

/**
 * Subscribes to Worker lifecycle updates (`ks:worker-state`) from the Tauri desktop host.
 * Listens on both Tauri v2's event bus (`plugin:event|listen`) and DOM `CustomEvent` so both
 * `app.emit` and `window.eval(dispatchEvent)` delivery paths work seamlessly.
 */
export function onDesktopWorkerState(handler: (state: DesktopWorkerState) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const domListener = (e: Event): void => {
    const detail = (e as CustomEvent<unknown>).detail;
    const parsed = parseDesktopWorkerState(detail);
    if (parsed) handler(parsed);
  };
  window.addEventListener("ks:worker-state", domListener);

  let disposed = false;
  let eventId: number | null = null;
  let callbackId: number | null = null;
  const internals = (window as unknown as TauriWindow).__TAURI_INTERNALS__;
  if (typeof internals?.invoke === "function" && typeof internals?.transformCallback === "function") {
    try {
      callbackId = internals.transformCallback((event: unknown) => {
        if (disposed) return;
        const payload = event && typeof event === "object" && "payload" in event
          ? (event as { payload?: unknown }).payload
          : event;
        const parsed = parseDesktopWorkerState(payload);
        if (parsed) handler(parsed);
      });
      void internals.invoke<number>("plugin:event|listen", {
        event: "ks:worker-state",
        target: { kind: "Any" },
        handler: callbackId,
      }).then((id) => {
        if (disposed) {
          void internals.invoke?.("plugin:event|unlisten", { event: "ks:worker-state", eventId: id }).catch(() => undefined);
        } else {
          eventId = id;
        }
      }).catch(() => undefined);
    } catch {
      /* fall back to DOM CustomEvent listener */
    }
  }

  return () => {
    disposed = true;
    window.removeEventListener("ks:worker-state", domListener);
    if (eventId !== null) {
      void internals?.invoke?.("plugin:event|unlisten", { event: "ks:worker-state", eventId }).catch(() => undefined);
    }
    if (callbackId !== null) {
      try {
        internals?.unregisterCallback?.(callbackId);
      } catch {
        /* ignore */
      }
    }
  };
}

/**
 * Subscribes to native desktop window maximize state changes (`ks:window-maximized`),
 * emitted by the Rust `WindowEvent::Resized` handler only when the maximize bit flips.
 * Eliminates high-frequency resize IPC polling on the frontend.
 */
export function onDesktopWindowMaximized(handler: (maximized: boolean) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const domListener = (e: Event): void => {
    const detail = (e as CustomEvent<unknown>).detail;
    if (typeof detail === "boolean") handler(detail);
  };
  window.addEventListener("ks:window-maximized", domListener);

  let disposed = false;
  let eventId: number | null = null;
  let callbackId: number | null = null;
  const internals = (window as unknown as TauriWindow).__TAURI_INTERNALS__;
  if (typeof internals?.invoke === "function" && typeof internals?.transformCallback === "function") {
    try {
      callbackId = internals.transformCallback((event: unknown) => {
        if (disposed) return;
        const payload = event && typeof event === "object" && "payload" in event
          ? (event as { payload?: unknown }).payload
          : event;
        if (typeof payload === "boolean") handler(payload);
      });
      void internals.invoke<number>("plugin:event|listen", {
        event: "ks:window-maximized",
        target: { kind: "Any" },
        handler: callbackId,
      }).then((id) => {
        if (disposed) {
          void internals.invoke?.("plugin:event|unlisten", { event: "ks:window-maximized", eventId: id }).catch(() => undefined);
        } else {
          eventId = id;
        }
      }).catch(() => undefined);
    } catch {
      /* fall back to DOM CustomEvent listener */
    }
  }

  return () => {
    disposed = true;
    window.removeEventListener("ks:window-maximized", domListener);
    if (eventId !== null) {
      void internals?.invoke?.("plugin:event|unlisten", { event: "ks:window-maximized", eventId }).catch(() => undefined);
    }
    if (callbackId !== null) {
      try {
        internals?.unregisterCallback?.(callbackId);
      } catch {
        /* ignore */
      }
    }
  };
}

/**
 * Subscribes to the Rust system tray's "手机配对与出门远程" event (`ks:open-pairing`).
 * Returns an unsubscribe cleanup callback.
 */
export function onDesktopOpenPairing(handler: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("ks:open-pairing", handler);
  return () => window.removeEventListener("ks:open-pairing", handler);
}
