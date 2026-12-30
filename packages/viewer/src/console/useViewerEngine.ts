/** Preact binding for ViewerEngine (one engine per mounted viewport). 查看器内核的 Preact 绑定。 */
import { useEffect, useRef, useState, type MutableRef } from "preact/hooks";
import type { MemoryPin, Vec3, ViewerErrorCode } from "../bridge/protocol";
import { ViewerEngine, type LoadedInfo } from "../viewer/viewerEngine";

export interface ViewerUiState {
  phase: "idle" | "loading" | "ready" | "error";
  progress: number | null;
  info: LoadedInfo | null;
  error: string | null;
  audioAvailable: boolean;
  audioPlaying: boolean;
  webgl2: boolean;
  /** Volumetric sway running. */
  swaying: boolean;
  /** RGBA16F HDR accumulation active (false = 8-bit fallback). */
  hdr: boolean;
}

export interface ViewerHandlers {
  onPinPlaced(position: Vec3): void;
  onPinSelected(pin: MemoryPin): void;
  onError(code: ViewerErrorCode, message: string): void;
}

const INITIAL: ViewerUiState = {
  phase: "idle",
  progress: null,
  info: null,
  error: null,
  audioAvailable: false,
  audioPlaying: false,
  webgl2: true,
  swaying: false,
  hdr: false,
};

export function useViewerEngine(
  host: MutableRef<HTMLDivElement | null>,
  handlers: ViewerHandlers,
): { engine: MutableRef<ViewerEngine | null>; state: ViewerUiState } {
  const engine = useRef<ViewerEngine | null>(null);
  const h = useRef(handlers);
  h.current = handlers;
  const [state, setState] = useState<ViewerUiState>(INITIAL);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const patch = (p: Partial<ViewerUiState>): void => setState((s) => ({ ...s, ...p }));
    // Download progress fires per network chunk (hundreds of times for a 60 MB scene):
    // re-render only when the displayed integer percentage actually changes.
    let lastPct: number | null | undefined;
    const e = new ViewerEngine(el, {
      onLoadStart: () => {
        lastPct = 0;
        patch({ phase: "loading", progress: 0, error: null, info: null });
      },
      onLoadProgress: (f) => {
        const pct = f === null ? null : Math.max(0, Math.min(100, Math.floor(f * 100)));
        if (pct === lastPct) return;
        lastPct = pct;
        patch({ progress: pct === null ? null : pct / 100 });
      },
      onFirstFrame: (info) => patch({ phase: "ready", info, progress: 1, error: null }),
      onClear: () => {
        lastPct = undefined;
        patch({ phase: "idle", progress: null, info: null, error: null, swaying: false });
      },
      onPinPlaced: (pos) => h.current.onPinPlaced(pos),
      onPinSelected: (pin) => h.current.onPinSelected(pin),
      onAudioChange: (available, playing) => patch({ audioAvailable: available, audioPlaying: playing }),
      onSwayChange: (on) => patch({ swaying: on }),
      onError: (code, message) => {
        if (code === "ERR_LOAD_FAILED") patch({ phase: engine.current?.loadedSpaceId ? "ready" : "error", error: message });
        h.current.onError(code, message);
      },
    });
    engine.current = e;
    patch({ webgl2: e.webgl2, hdr: e.hdrActive });
    return () => {
      e.dispose();
      engine.current = null;
    };
  }, [host]);

  return { engine, state };
}
