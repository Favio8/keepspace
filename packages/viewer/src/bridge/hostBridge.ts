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
const FULL_HASH_LIMIT = 4096;
const MAX_RECENT_SIGS = 32;

type MessageChannel = "window" | "document";

/**
 * Lightweight primitive signature that never slices/retains multi-MB strings.
 * - `<= 4096` chars: hashes the ENTIRE string with two independent 32-bit mixers so distinct
 *   control messages with identical headers/tails never collide.
 * - `> 4096` chars (e.g. inline base64 splats): hashes head (256), tail (256), and evenly
 *   spaced interior strides across the entire payload + total length.
 */
export function stringSignature(s: string): string {
  const len = s.length;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  if (len <= FULL_HASH_LIMIT) {
    for (let i = 0; i < len; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
  }
  const headEnd = 256;
  const tailStart = len - 256;
  for (let i = 0; i < headEnd; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  const span = tailStart - headEnd;
  const stride = Math.max(1, Math.floor(span / 256));
  for (let pos = headEnd; pos < tailStart; pos += stride) {
    const end = Math.min(tailStart, pos + 4);
    for (let j = pos; j < end; j++) {
      const c = s.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + j), 0x85ebca6b);
    }
  }
  for (let i = tailStart; i < len; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export class HostBridge {
  private readonly onWindow = (event: Event): void => this.handle(event, "window");
  private readonly onDocument = (event: Event): void => this.handle(event, "document");
  /**
   * The same message may be dispatched on both `window` and `document` (Android WebView).
   * Track recent signatures per channel so dual-channel echoes are dropped without ever
   * swallowing distinct messages (or intentional repeats on the same channel) in the same ms.
   */
  private readonly recentSigs = new Map<string, { at: number; channel: MessageChannel }>();
  private seenObjects = new WeakMap<object, { at: number; channel: MessageChannel }>();

  constructor(
    private readonly onMessage: HostMessageHandler,
    private readonly onInvalid: InvalidMessageHandler,
  ) {
    window.addEventListener("message", this.onWindow);
    document.addEventListener("message", this.onDocument);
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
    window.removeEventListener("message", this.onWindow);
    document.removeEventListener("message", this.onDocument);
    this.recentSigs.clear();
  }

  private pruneRecent(now: number): void {
    for (const [k, v] of this.recentSigs) {
      if (now - v.at >= DEDUPE_MS) this.recentSigs.delete(k);
    }
    if (this.recentSigs.size >= MAX_RECENT_SIGS) {
      const oldest = this.recentSigs.keys().next().value;
      if (oldest !== undefined) this.recentSigs.delete(oldest);
    }
  }

  private isDuplicate(data: unknown, now: number, channel: MessageChannel): boolean {
    if (typeof data === "string") {
      this.pruneRecent(now);
      const sig = stringSignature(data);
      const prev = this.recentSigs.get(sig);
      if (prev && prev.channel !== channel && now - prev.at < DEDUPE_MS) {
        this.recentSigs.delete(sig);
        return true;
      }
      this.recentSigs.set(sig, { at: now, channel });
      return false;
    }
    if (typeof data === "object" && data !== null) {
      const prev = this.seenObjects.get(data);
      if (prev && prev.channel !== channel && now - prev.at < DEDUPE_MS) {
        this.seenObjects.delete(data);
        return true;
      }
      this.seenObjects.set(data, { at: now, channel });
    }
    return false;
  }

  private handle(event: Event, channel: MessageChannel): void {
    if (!(event instanceof MessageEvent) && !("data" in event)) return;
    const data: unknown = (event as MessageEvent<unknown>).data;
    if (this.isDuplicate(data, performance.now(), channel)) return;
    const result = parseHostMessage(data);
    if (result.ok) {
      if (import.meta.env.DEV) console.debug("[keepspace-bridge] ←", result.message.type);
      this.onMessage(result.message);
    } else if (result.relevant) {
      this.onInvalid(result.reason);
    }
  }
}
