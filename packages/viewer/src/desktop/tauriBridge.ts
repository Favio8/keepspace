/**
 * Zero-dependency bridge to the Tauri v2 desktop host via `window.__TAURI_INTERNALS__`.
 * Safe no-op in regular browsers; never imported by `embedApp.ts` so `embed.html` stays clean.
 * 零依赖 Tauri v2 桌面桥接层：普通浏览器下自动降级为无操作。
 */

interface TauriInternals {
  invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

interface TauriWindow {
  __TAURI_INTERNALS__?: TauriInternals;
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

/**
 * Subscribes to the Rust system tray's "手机配对与出门远程" event (`ks:open-pairing`).
 * Returns an unsubscribe cleanup callback.
 */
export function onDesktopOpenPairing(handler: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("ks:open-pairing", handler);
  return () => window.removeEventListener("ks:open-pairing", handler);
}
