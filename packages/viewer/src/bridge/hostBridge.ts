/**
 * Transport for keepspace-bridge/v1 (CONTRACTS.md §3.1).
 * - Inbound: listens on BOTH `window` and `document` "message" (Android WebView dispatches on document).
 * - Outbound: `window.ReactNativeWebView.postMessage` or `window.parent.postMessage(raw, "*")`.
 * 双通道监听 window + document，兼容 Android WebView；出站优先 ReactNativeWebView。
 */
import {
  BRIDGE_PROTOCOL,
  type HostToViewerMessage,
  type ViewerToHostPayload,
  type ViewerToHostType,
} from "./protocol";
import { parseHostMessage } from "./validate";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(message: string): void };
  }
}

export type HostMessageHandler = (message: HostToViewerMessage) => void;
export type InvalidMessageHandler = (reason: string) => void;

const DEDUPE_MS = 50;

/** `len:hashHead64:hashTail32` as a fresh primitive (never a slice of the input). */
export function stringSignature(s: string): string {
  let h1 = 0x811c9dc5;
  const headEnd = Math.min(64, s.length);
  for (let i = 0; i < headEnd; i++) h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193);
  let h2 = 0x811c9dc5;
  for (let i = Math.max(headEnd, s.length - 32); i < s.length; i++) h2 = Math.imul(h2 ^ s.charCodeAt(i), 0x01000193);
  return `${s.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export class HostBridge {
  private readonly listener = (event: Event): void => this.handle(event);
  /**
   * The same message may be dispatched on both window and document. De-dupe within a short
   * window by a lightweight signature (length + head + tail) for strings and by identity
   * (WeakSet) for objects, so multi-MB LOAD_SPACE payloads are never retained.
   */
  private lastSig: string | null = null;
  private lastSigAt = 0;
  private seenObjects = new WeakSet<object>();
  private lastObjAt = 0;

  constructor(
    private readonly onMessage: HostMessageHandler,
    private readonly onInvalid: InvalidMessageHandler,
  ) {
    window.addEventListener("message", this.listener);
    document.addEventListener("message", this.listener);
  }

  /** True when a host exists that can receive our messages. */
  get connected(): boolean {
    return Boolean(window.ReactNativeWebView) || (window.parent !== undefined && window.parent !== window);
  }

  post<T extends ViewerToHostType>(type: T, payload: ViewerToHostPayload<T>): void {
    const raw = JSON.stringify({ protocol: BRIDGE_PROTOCOL, type, payload, timestamp: Date.now() });
    try {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(raw);
      } else if (window.parent && window.parent !== window) {
        window.parent.postMessage(raw, "*");
      }
    } catch (err) {
      console.warn("[keepspace-bridge] post failed", err);
    }
    if (import.meta.env.DEV) console.debug("[keepspace-bridge] →", type, payload);
  }

  dispose(): void {
    window.removeEventListener("message", this.listener);
    document.removeEventListener("message", this.listener);
  }

  private isDuplicate(data: unknown, now: number): boolean {
    if (typeof data === "string") {
      // Numeric signature: V8 substrings can keep the multi-MB parent string alive, so hash
      // the first 64 and last 32 code units instead of storing slices.
      const sig = stringSignature(data);
      const dup = sig === this.lastSig && now - this.lastSigAt < DEDUPE_MS;
      this.lastSig = sig;
      this.lastSigAt = now;
      return dup;
    }
    if (typeof data === "object" && data !== null) {
      if (now - this.lastObjAt >= DEDUPE_MS) this.seenObjects = new WeakSet();
      this.lastObjAt = now;
      if (this.seenObjects.has(data)) return true;
      this.seenObjects.add(data);
    }
    return false;
  }

  private handle(event: Event): void {
    if (!(event instanceof MessageEvent) && !("data" in event)) return;
    const data: unknown = (event as MessageEvent<unknown>).data;
    if (this.isDuplicate(data, performance.now())) return;
    const result = parseHostMessage(data);
    if (result.ok) {
      if (import.meta.env.DEV) console.debug("[keepspace-bridge] ←", result.message.type);
      this.onMessage(result.message);
    } else if (result.relevant) {
      this.onInvalid(result.reason);
    }
  }
}
