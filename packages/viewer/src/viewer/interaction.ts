/**
 * Tap / double-tap recognition on the canvas that coexists with OrbitControls drags.
 * A tap = pointer released within 8 px and 450 ms of press, single pointer only.
 *
 * `pointerup` / `pointercancel` are observed on `window` (not the canvas) so a finger or
 * stylus that slides off the canvas before lifting can never leave a stale id in
 * `activePointers` (which would otherwise mark every later tap as multi-touch forever).
 * `window.blur` (alt-tab, system dialogs, WebView backgrounding) drops all pointers.
 * 点击/双击识别：与轨道拖拽共存，位移 < 8px 且时长 < 450ms 视为点击；抬起事件挂在 window 上防止“卡死”。
 */
export interface TapHandlers {
  onPointerDown(): void;
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
}

const TAP_SLOP = 8;
const TAP_MS = 450;
const DOUBLE_MS = 320;
const DOUBLE_SLOP = 28;

export class TapDetector {
  private down: { id: number; x: number; y: number; t: number } | null = null;
  private activePointers = new Set<number>();
  private multi = false;
  private lastTap: { x: number; y: number; t: number } | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(
    private readonly el: HTMLElement,
    private readonly handlers: TapHandlers,
  ) {
    const listen = <T extends Event>(target: EventTarget, type: string, fn: (e: T) => void): void => {
      target.addEventListener(type, fn as EventListener);
      this.offs.push(() => target.removeEventListener(type, fn as EventListener));
    };
    listen<PointerEvent>(el, "pointerdown", (e) => this.onDown(e));
    listen<PointerEvent>(window, "pointerup", (e) => this.onUp(e));
    listen<PointerEvent>(window, "pointercancel", (e) => this.release(e.pointerId, true));
    listen<Event>(window, "blur", () => this.reset());
    listen<Event>(el, "contextmenu", (e) => e.preventDefault());
  }

  private local(e: PointerEvent): { x: number; y: number } {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private onDown(e: PointerEvent): void {
    this.activePointers.add(e.pointerId);
    this.handlers.onPointerDown();
    if (this.activePointers.size > 1) {
      this.multi = true;
      this.down = null;
      return;
    }
    if (e.button !== 0) {
      this.down = null;
      return;
    }
    this.multi = false;
    const p = this.local(e);
    this.down = { id: e.pointerId, x: p.x, y: p.y, t: performance.now() };
  }

  private release(id: number, cancelled = false): void {
    this.activePointers.delete(id);
    if (cancelled && this.down?.id === id) this.down = null;
    if (this.activePointers.size === 0) this.multi = false;
  }

  /** Forget every pointer (window lost focus: pointerup may never arrive). */
  private reset(): void {
    this.activePointers.clear();
    this.multi = false;
    this.down = null;
  }

  private onUp(e: PointerEvent): void {
    const d = this.down;
    const wasMulti = this.multi;
    this.release(e.pointerId);
    if (!d || d.id !== e.pointerId || wasMulti) return;
    this.down = null;
    const p = this.local(e);
    const now = performance.now();
    if (Math.hypot(p.x - d.x, p.y - d.y) > TAP_SLOP || now - d.t > TAP_MS) return;

    const last = this.lastTap;
    if (last && now - last.t < DOUBLE_MS && Math.hypot(p.x - last.x, p.y - last.y) < DOUBLE_SLOP) {
      this.lastTap = null;
      this.handlers.onDoubleTap(p.x, p.y);
      return;
    }
    this.lastTap = { x: p.x, y: p.y, t: now };
    this.handlers.onTap(p.x, p.y);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.reset();
  }
}
