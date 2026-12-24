/**
 * Custom Warm-Gallery frameless titlebar for Tauri v2 desktop.
 * Renders only inside Tauri desktop and automatically hides during 3D fullscreen.
 * 桌面端无边框自定义标题栏（暖纸画廊风），仅在 Tauri 桌面端且非全屏时渲染。
 */
import type { JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  hideDesktopWindow,
  isDesktopWindowMaximized,
  isTauriDesktop,
  minimizeDesktopWindow,
  onDesktopWindowMaximized,
  startDesktopWindowDragging,
  toggleMaximizeDesktopWindow,
} from "../../desktop/tauriBridge";

const RESIZE_FALLBACK_DEBOUNCE_MS = 250;

export function Titlebar(): JSX.Element | null {
  const desktop = isTauriDesktop();
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(() => typeof document !== "undefined" && document.fullscreenElement !== null);
  const lastToggleRef = useRef(0);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!desktop) return;
    let alive = true;
    let gotPushEvent = false;
    let resizeTimer = 0;

    const queryMaximized = (): void => {
      const seq = ++seqRef.current;
      void isDesktopWindowMaximized().then((next) => {
        if (alive && seq === seqRef.current) setMaximized(next);
      });
    };

    queryMaximized();

    // Primary path: Rust emits `ks:window-maximized` only when the maximize bit changes.
    const offMaximized = onDesktopWindowMaximized((next) => {
      if (!alive) return;
      gotPushEvent = true;
      if (resizeTimer) {
        window.clearTimeout(resizeTimer);
        resizeTimer = 0;
      }
      seqRef.current++;
      setMaximized(next);
    });

    // Debounced fallback only for older Rust hosts that do not emit `ks:window-maximized`.
    const onResize = (): void => {
      if (gotPushEvent) return;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = 0;
        if (alive && !gotPushEvent) queryMaximized();
      }, RESIZE_FALLBACK_DEBOUNCE_MS);
    };

    const onFullscreen = (): void => {
      setFullscreen(document.fullscreenElement !== null);
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("fullscreenchange", onFullscreen);
    return () => {
      alive = false;
      offMaximized();
      if (resizeTimer) window.clearTimeout(resizeTimer);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("fullscreenchange", onFullscreen);
    };
  }, [desktop]);

  const handleToggleMaximize = useCallback(async () => {
    lastToggleRef.current = Date.now();
    const seq = ++seqRef.current;
    const next = await toggleMaximizeDesktopWindow();
    if (seq === seqRef.current) setMaximized(next);
  }, []);

  if (!desktop || fullscreen) return null;

  const isButtonTarget = (target: EventTarget | null): boolean =>
    target instanceof Element && target.closest("button") !== null;

  const onDragMouseDown = (e: JSX.TargetedMouseEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || isButtonTarget(e.target)) return;
    if (e.detail === 2) {
      void handleToggleMaximize();
      return;
    }
    startDesktopWindowDragging();
  };

  const onDragDoubleClick = (e: JSX.TargetedMouseEvent<HTMLDivElement>): void => {
    if (isButtonTarget(e.target)) return;
    // Avoid double-toggling when `onDragMouseDown` already handled `e.detail === 2`.
    if (Date.now() - lastToggleRef.current < 250) return;
    void handleToggleMaximize();
  };

  return (
    <header class="ks-titlebar" role="banner">
      <div
        class="ks-titlebar__drag"
        onMouseDown={onDragMouseDown}
        onDblClick={onDragDoubleClick}
      >
        <svg class="ks-titlebar__mark" width="16" height="16" viewBox="190 190 644 644" aria-hidden="true">
          <path
            d="M 246.00 305.53 A 8.00 8.00 0 0 1 250.00 298.60 L 388.00 218.93 A 8.00 8.00 0 0 1 400.00 225.86 L 400.00 798.14 A 8.00 8.00 0 0 1 388.00 805.07 L 250.00 725.40 A 8.00 8.00 0 0 1 246.00 718.47 Z"
            fill="#141416"
          />
          <path
            d="M 426.00 419.85 A 8.00 8.00 0 0 1 430.00 412.92 L 766.00 218.93 A 8.00 8.00 0 0 1 778.00 225.86 L 778.00 370.90 A 8.00 8.00 0 0 1 774.00 377.83 L 438.00 571.82 A 8.00 8.00 0 0 1 426.00 564.89 Z"
            fill="#57534E"
          />
          <path
            d="M 433.15 615.80 A 8.00 8.00 0 0 1 433.22 601.86 L 563.65 529.22 A 8.00 8.00 0 0 1 571.54 529.28 L 774.00 646.17 A 8.00 8.00 0 0 1 778.00 653.10 L 778.00 798.24 A 8.00 8.00 0 0 1 766.04 805.20 Z"
            fill="#E07A12"
          />
        </svg>
        <span class="ks-titlebar__title">
          Keep<span>Space</span>
        </span>
      </div>
      <div class="ks-titlebar__controls">
        <button
          type="button"
          class="ks-titlebar__btn"
          aria-label="最小化"
          title="最小化"
          onClick={() => minimizeDesktopWindow()}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <line x1="2" y1="6" x2="10" y2="6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
        <button
          type="button"
          class="ks-titlebar__btn"
          aria-label={maximized ? "还原" : "最大化"}
          title={maximized ? "还原" : "最大化"}
          onClick={() => void handleToggleMaximize()}
        >
          {maximized ? (
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="1.75" y="3.5" width="6.75" height="6.75" rx="0.6" fill="none" stroke="currentColor" stroke-width="1.15" />
              <path
                d="M3.75 3.5V2.35a.6.6 0 0 1 .6-.6h5.3a.6.6 0 0 1 .6.6v5.3a.6.6 0 0 1-.6.6H8.5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.15"
              />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
              <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="0.75" fill="none" stroke="currentColor" stroke-width="1.15" />
            </svg>
          )}
        </button>
        <button
          type="button"
          class="ks-titlebar__btn ks-titlebar__btn--close"
          aria-label="最小化到托盘"
          title="最小化到系统托盘（右键托盘可彻底退出）"
          onClick={() => hideDesktopWindow()}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
          </svg>
        </button>
      </div>
    </header>
  );
}
