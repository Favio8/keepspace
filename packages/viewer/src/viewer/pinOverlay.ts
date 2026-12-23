/**
 * Memory Pin markers: frosted amber-gold DOM pins anchored at 3D world positions,
 * re-projected every rendered frame with perspective scaling and soft fades when far,
 * occluded or behind the camera. Also draws tap ripples for pin placement feedback.
 *
 * Per-frame cost is kept flat: no array allocation, and every style property is written only
 * when its serialized value actually changed (pins at rest cause zero style invalidation).
 * 记忆图钉：琥珀金磨砂胶囊点，逐帧投影到屏幕，随距离缩放，远处/遮挡/背面渐隐；仅在值变化时写 DOM 样式。
 */
import * as THREE from "three";
import type { MemoryPin, Vec3 } from "../bridge/protocol";

interface PinEntry {
  pin: MemoryPin;
  el: HTMLButtonElement;
  occluded: boolean;
  /** Projected inside the viewport on the last update (occlusion rays skip offscreen pins). */
  onscreen: boolean;
  // Last values written to el.style / classList (diff-checked).
  transform: string;
  opacity: string;
  pointer: string;
  z: string;
  flipped: boolean;
}

const tmp = new THREE.Vector3();
const viewTmp = new THREE.Vector3();
const DRAFT_ID = "__draft__";
/** Labels within this many CSS px of the right edge open towards the left instead. */
const LABEL_FLIP_PX = 200;

export class PinOverlay {
  readonly root: HTMLDivElement;
  private entries = new Map<string, PinEntry>();
  private draft: PinEntry | null = null;
  private selectedId: string | null = null;
  private visible = true;
  sceneRadius = 2;

  constructor(
    container: HTMLElement,
    private readonly onSelect: (pin: MemoryPin) => void,
  ) {
    this.root = document.createElement("div");
    this.root.className = "ks-pin-layer";
    container.appendChild(this.root);
  }

  private entry(pin: MemoryPin, el: HTMLButtonElement): PinEntry {
    return { pin, el, occluded: false, onscreen: false, transform: "", opacity: "", pointer: "", z: "", flipped: false };
  }

  setPins(pins: MemoryPin[]): void {
    const keep = new Set(pins.map((p) => p.id));
    for (const [id, entry] of this.entries) {
      if (!keep.has(id)) {
        entry.el.remove();
        this.entries.delete(id);
      }
    }
    for (const pin of pins) {
      const existing = this.entries.get(pin.id);
      if (existing) {
        existing.pin = pin;
        this.label(existing.el, pin.title);
      } else {
        const el = this.createEl(pin);
        el.classList.toggle("is-selected", pin.id === this.selectedId);
        this.entries.set(pin.id, this.entry(pin, el));
      }
    }
  }

  get count(): number {
    return this.entries.size;
  }

  getPin(id: string): MemoryPin | null {
    return this.entries.get(id)?.pin ?? null;
  }

  pinIds(): string[] {
    return Array.from(this.entries.keys());
  }

  isOnscreen(id: string): boolean {
    return this.entries.get(id)?.onscreen ?? false;
  }

  setDraft(position: Vec3 | null): void {
    if (!position) {
      this.draft?.el.remove();
      this.draft = null;
      return;
    }
    const pin: MemoryPin = { id: DRAFT_ID, position, title: "", note: "", photos: [], created_at: "" };
    if (this.draft) this.draft.pin = pin;
    else {
      const el = this.createEl(pin);
      el.classList.add("is-draft");
      el.tabIndex = -1;
      this.draft = this.entry(pin, el);
    }
  }

  setSelected(id: string | null): void {
    if (id === this.selectedId) return;
    this.selectedId = id;
    for (const [pid, e] of this.entries) e.el.classList.toggle("is-selected", pid === id);
  }

  setVisible(v: boolean): void {
    this.visible = v;
    this.root.classList.toggle("is-hidden", !v);
  }

  /** Returns true when the occlusion flag actually changed (caller schedules a redraw). */
  setOccluded(id: string, occluded: boolean): boolean {
    const e = this.entries.get(id);
    if (!e || e.occluded === occluded) return false;
    e.occluded = occluded;
    return true;
  }

  private label(el: HTMLButtonElement, title: string): void {
    el.setAttribute("aria-label", title || "Memory pin");
    const span = el.querySelector(".ks-pin__label");
    if (span && span.textContent !== title) span.textContent = title;
  }

  private createEl(pin: MemoryPin): HTMLButtonElement {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "ks-pin";
    el.innerHTML = '<span class="ks-pin__halo"></span><span class="ks-pin__dot"></span><span class="ks-pin__label"></span>';
    this.label(el, pin.title);
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const entry = this.entries.get(pin.id);
      if (entry) this.onSelect(entry.pin);
    });
    this.root.appendChild(el);
    return el;
  }

  /** Projects every pin; called once per rendered frame. */
  update(camera: THREE.PerspectiveCamera, width: number, height: number): void {
    if (!this.visible) return;
    for (const entry of this.entries.values()) this.project(entry, camera, width, height);
    if (this.draft) this.project(this.draft, camera, width, height);
  }

  private project(entry: PinEntry, camera: THREE.PerspectiveCamera, width: number, height: number): void {
    const [x, y, z] = entry.pin.position;
    tmp.set(x, y, z);
    const dist = tmp.distanceTo(camera.position);
    // View-space depth first: projecting a point on/behind the camera plane divides by w≈0.
    viewTmp.copy(tmp).applyMatrix4(camera.matrixWorldInverse);
    const ahead = -viewTmp.z > 1e-6;
    tmp.project(camera);
    const finite = Number.isFinite(tmp.x) && Number.isFinite(tmp.y) && Number.isFinite(tmp.z);
    const behind = !ahead || !finite || tmp.z > 1 || tmp.z < -1;
    const offscreen = !behind && (Math.abs(tmp.x) > 1.15 || Math.abs(tmp.y) > 1.15);
    const style = entry.el.style;
    if (behind || offscreen) {
      entry.onscreen = false;
      if (entry.opacity !== "0") style.opacity = entry.opacity = "0";
      if (entry.pointer !== "none") style.pointerEvents = entry.pointer = "none";
      return;
    }
    entry.onscreen = true;
    const sx = (tmp.x * 0.5 + 0.5) * width;
    const sy = (-tmp.y * 0.5 + 0.5) * height;
    const ref = Math.max(0.6, this.sceneRadius * 2);
    const scale = THREE.MathUtils.clamp(ref / Math.max(dist, 1e-3), 0.75, 1.3);
    const farFade = THREE.MathUtils.clamp(1.4 - dist / (this.sceneRadius * 4), 0.35, 1);
    const isSelected = entry.pin.id === this.selectedId;
    const opacity = (isSelected ? 1 : entry.occluded ? Math.min(farFade, 0.32) : farFade).toFixed(2);
    const transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
    // Nearer pins stack above farther ones. The value never escapes the viewport: the stage
    // is its own stacking context (isolation: isolate), so HUD / sheets always stay on top.
    const zIndex = String(Math.max(1, 10000 - Math.round(dist * 100)));
    const flip = sx > width - LABEL_FLIP_PX;
    if (entry.transform !== transform) style.transform = entry.transform = transform;
    if (entry.opacity !== opacity) style.opacity = entry.opacity = opacity;
    if (entry.pointer !== "auto") style.pointerEvents = entry.pointer = "auto";
    if (entry.z !== zIndex) style.zIndex = entry.z = zIndex;
    if (entry.flipped !== flip) {
      entry.flipped = flip;
      entry.el.classList.toggle("is-flip", flip);
    }
  }

  ripple(x: number, y: number, kind: "hit" | "miss"): void {
    const el = document.createElement("div");
    el.className = `ks-ripple ks-ripple--${kind}`;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    this.root.appendChild(el);
    window.setTimeout(() => el.remove(), 900);
  }

  dispose(): void {
    this.root.remove();
    this.entries.clear();
  }
}
