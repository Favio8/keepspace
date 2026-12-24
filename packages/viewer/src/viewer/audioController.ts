/**
 * Ambient audio engine. Primary path: Web Audio API — decoded AudioBuffer looped gaplessly
 * through a GainNode with 300 ms linear ramps (no clicks/pops). Fallback: HTMLAudioElement
 * `loop` with a rAF-driven linear volume ramp. Silently inert when a space has no audio.
 *
 * Race-safe: `toggleSeq` guards every async suspension so rapid mute/unmute toggles never fight,
 * previous `rampElement` promises always resolve before cancelling rAF, and `<audio>` errors
 * report cleanly.
 * 环境音：Web Audio GainNode 300ms 线性淡入淡出 + 无缝循环；防并发 toggle 竞态与 Promise 泄漏。
 */
import { fetchArrayBuffer } from "./splat/loadSplat";

export const AUDIO_FADE_MS = 300;
const DEFAULT_VOLUME = 0.8;
const RESUME_WAIT_MS = 250;

type AudioCtor = typeof AudioContext;
type HoldableAudioParam = AudioParam & { cancelAndHoldAtTime?: (cancelTime: number) => AudioParam };

function audioContextCtor(): AudioCtor | null {
  const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

const isNotAllowed = (err: unknown): boolean =>
  typeof err === "object" && err !== null && (err as { name?: unknown }).name === "NotAllowedError";

const wait = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

export interface AudioSource {
  url?: string | null;
  base64?: string | null;
}

export class AudioController {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private node: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  private element: HTMLAudioElement | null = null;
  private rampRaf = 0;
  private rampResolve: (() => void) | null = null;
  private stopTimer = 0;
  private loadToken = 0;
  private toggleSeq = 0;
  private loadAbort: AbortController | null = null;
  private _muted = true;
  private _volume = DEFAULT_VOLUME;
  private _available = false;
  private lastEmitted: boolean | null = null;
  onError: ((message: string) => void) | null = null;
  onStateChange: ((playing: boolean) => void) | null = null;

  get available(): boolean {
    return this._available;
  }

  get playing(): boolean {
    if (!this._available || this._muted) return false;
    if (this.buffer && this.ctx) return this.ctx.state === "running";
    if (this.element) return !this.element.paused;
    return false;
  }

  private emitState(): void {
    const now = this.playing;
    if (now === this.lastEmitted) return;
    this.lastEmitted = now;
    this.onStateChange?.(now);
  }

  private cancelElementRamp(): void {
    if (this.rampRaf) {
      cancelAnimationFrame(this.rampRaf);
      this.rampRaf = 0;
    }
    const prev = this.rampResolve;
    this.rampResolve = null;
    prev?.();
  }

  /** Loads (or clears) the ambient track. Resolves false when there is no audio or superseded. */
  async load(source: AudioSource): Promise<boolean> {
    const token = ++this.loadToken;
    this.toggleSeq++;
    this.unload();
    this.emitState();
    const src = source.base64
      ? source.base64.startsWith("data:") ? source.base64 : `data:audio/mp4;base64,${source.base64}`
      : source.url ?? null;
    if (!src) return false;
    const Ctor = audioContextCtor();
    if (Ctor) {
      const abort = new AbortController();
      this.loadAbort = abort;
      try {
        if (!this.ctx) {
          this.ctx = new Ctor();
          this.ctx.onstatechange = () => this.emitState();
        }
        const data = await fetchArrayBuffer(src, undefined, abort.signal);
        if (token !== this.loadToken || abort.signal.aborted) return false;
        const decoded = await this.ctx.decodeAudioData(data);
        if (token !== this.loadToken || abort.signal.aborted || !this.ctx) return false;
        this.buffer = decoded;
        this.gain = this.ctx.createGain();
        this.gain.gain.value = 0;
        this.gain.connect(this.ctx.destination);
        this._available = true;
        return true;
      } catch (err) {
        if (token !== this.loadToken || abort.signal.aborted) return false;
        console.warn("[audio] Web Audio path failed, falling back to <audio>", err);
      } finally {
        if (this.loadAbort === abort) this.loadAbort = null;
      }
    }
    if (token !== this.loadToken) return false;
    const el = new Audio();
    if (/^https?:/i.test(src)) el.crossOrigin = "anonymous";
    el.loop = true;
    el.preload = "auto";
    el.volume = 0;
    el.addEventListener("playing", () => this.emitState());
    el.addEventListener("pause", () => this.emitState());
    el.addEventListener("error", () => {
      if (this.element !== el) return;
      this._muted = true;
      this.emitState();
      const code = el.error?.code;
      this.onError?.(code ? `Audio element error (code ${code})` : "Audio playback failed");
    });
    el.src = src;
    this.element = el;
    this._available = true;
    return true;
  }

  /** `muted` undefined → toggle. Ramps over 300 ms. */
  async toggle(muted?: boolean, volume?: number): Promise<void> {
    if (!this._available) return;
    if (volume !== undefined) this._volume = Math.min(1, Math.max(0, volume));
    const nextMuted = muted ?? !this._muted;
    this._muted = nextMuted;
    const token = this.loadToken;
    const seq = ++this.toggleSeq;
    try {
      if (this.buffer && this.ctx && this.gain) await this.rampWebAudio(nextMuted, token, seq);
      else if (this.element) await this.rampElement(nextMuted, token, seq);
    } catch (err) {
      if (token !== this.loadToken || seq !== this.toggleSeq) return;
      if (isNotAllowed(err)) {
        this.emitState();
        return;
      }
      this._muted = true;
      this.emitState();
      this.onError?.(err instanceof Error ? err.message : String(err));
      return;
    }
    if (token === this.loadToken && seq === this.toggleSeq) this.emitState();
  }

  /** Browsers start audio suspended until a user gesture; call from any gesture. */
  unlock(): void {
    if (this._muted || !this._available) return;
    const token = this.loadToken;
    const seq = this.toggleSeq;
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().then(() => token === this.loadToken && this.emitState(), () => undefined);
    } else if (this.element && this.element.paused) {
      const el = this.element;
      el.play().then(() => {
        if (token !== this.loadToken || seq !== this.toggleSeq || this.element !== el) return;
        void this.rampElement(this._muted, token, seq).catch(() => undefined);
      }, () => undefined);
    }
  }

  private async rampWebAudio(muted: boolean, token: number, seq: number): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    if (ctx.state === "suspended" && !muted) {
      await Promise.race([ctx.resume().catch(() => undefined), wait(RESUME_WAIT_MS)]);
    }
    if (token !== this.loadToken || seq !== this.toggleSeq || this.ctx !== ctx || !this.gain || !this.buffer) return;
    const gain = this.gain.gain as HoldableAudioParam;
    if (!muted && !this.node) {
      const node = ctx.createBufferSource();
      node.buffer = this.buffer;
      node.loop = true;
      node.connect(this.gain);
      node.start();
      this.node = node;
    }
    const now = ctx.currentTime;
    if (typeof gain.cancelAndHoldAtTime === "function") {
      gain.cancelAndHoldAtTime(now);
    } else {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
    }
    gain.linearRampToValueAtTime(muted ? 0 : this._volume, now + AUDIO_FADE_MS / 1000);
    window.clearTimeout(this.stopTimer);
    this.stopTimer = 0;
    if (muted && this.node) {
      const node = this.node;
      this.stopTimer = window.setTimeout(() => {
        this.stopTimer = 0;
        if (!this._muted || this.node !== node || token !== this.loadToken || seq !== this.toggleSeq) return;
        try {
          node.stop();
        } catch {
          /* already stopped */
        }
        node.disconnect();
        this.node = null;
      }, AUDIO_FADE_MS + 60);
    }
  }

  private async rampElement(muted: boolean, token: number, seq: number): Promise<void> {
    const el = this.element;
    if (!el) return;
    if (!muted && el.paused) await el.play();
    if (token !== this.loadToken || seq !== this.toggleSeq || this.element !== el) return;
    const from = el.volume;
    const to = muted ? 0 : this._volume;
    const start = performance.now();
    this.cancelElementRamp();
    await new Promise<void>((resolve) => {
      this.rampResolve = resolve;
      const done = (): void => {
        if (this.rampResolve === resolve) this.rampResolve = null;
        this.rampRaf = 0;
        resolve();
      };
      const step = (now: number): void => {
        if (this.element !== el || token !== this.loadToken || seq !== this.toggleSeq) return done();
        const t = Math.min(1, (now - start) / AUDIO_FADE_MS);
        el.volume = from + (to - from) * t;
        if (t < 1) this.rampRaf = requestAnimationFrame(step);
        else done();
      };
      this.rampRaf = requestAnimationFrame(step);
    });
    if (muted && this._muted && this.element === el && token === this.loadToken && seq === this.toggleSeq) {
      el.pause();
    }
  }

  private unload(): void {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.cancelElementRamp();
    window.clearTimeout(this.stopTimer);
    this.stopTimer = 0;
    try {
      this.node?.stop();
    } catch {
      /* already stopped */
    }
    this.node?.disconnect();
    this.gain?.disconnect();
    this.node = null;
    this.gain = null;
    this.buffer = null;
    if (this.element) {
      this.element.pause();
      this.element.removeAttribute("src");
      this.element.load();
      this.element = null;
    }
    this._available = false;
    this._muted = true;
  }

  clear(): void {
    this.loadToken++;
    this.toggleSeq++;
    this.unload();
    this.emitState();
  }

  dispose(): void {
    this.loadToken++;
    this.toggleSeq++;
    this.unload();
    if (this.ctx) this.ctx.onstatechange = null;
    void this.ctx?.close();
    this.ctx = null;
  }
}
