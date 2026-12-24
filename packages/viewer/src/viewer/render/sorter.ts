/**
 * Depth-sort scheduler. Small scenes sort synchronously (lowest latency); large scenes use
 * an inline Blob worker. If the worker cannot start (CSP, file:// origin quirks in some
 * WebViews), it falls back to main-thread sorting transparently.
 *
 * Zero-allocation: two pre-allocated index buffers ping-pong between the GPU attribute
 * (front) and the worker (back) as Transferables. A re-sort is triggered only when the view
 * direction changes; pure dolly / pinch-zoom (translation only) re-sorts only if it could
 * reveal splats that the last pass culled as "behind the camera".
 * 小场景主线程同步排序；大场景用内联 Worker（双缓冲零分配），Worker 不可用时自动降级。
 */
import SortWorker from "./sortWorker?worker&inline";
import { BEHIND_CAMERA_Z, createScratch, sortSplats, type SortBounds, type SortScratch } from "./sortCore";
import type { SortRequest, SortResponse } from "./sortWorker";

const SYNC_THRESHOLD = 60_000;
/**
 * Re-sort once any view-direction component moved by ≥ 0.005 (≈ 0.29° of rotation). Below
 * that the back-to-front order is visually identical (with 65,536 depth levels a coarser
 * threshold would let stale order show at layered edges), and OrbitControls' damping tail
 * (dozens of sub-0.1° frames) still does not trigger a full O(n) sort per frame.
 */
const DIR_EPS = 0.005;

export type Row = [number, number, number, number];

/** Receives the buffer to draw from and how many leading instances are visible. */
export type ApplySorted = (indices: Float32Array, visible: number) => void;

export class SplatSorter {
  mode: "worker" | "main-thread" = "main-thread";
  /** Invoked after an asynchronous (worker) sort landed, so the engine schedules a redraw. */
  onApplied: (() => void) | null = null;

  private worker: Worker | null = null;
  private scratch: SortScratch | null = null;
  private lastRow: Row | null = null;
  private pending: Row | null = null;
  private inFlight = false;
  private seq = 0;
  private visible: number;
  private front: Float32Array;
  private back: Float32Array | null;

  constructor(
    private readonly centers: Float32Array,
    private readonly count: number,
    private readonly bounds: SortBounds | null,
    initial: Float32Array,
    private readonly apply: ApplySorted,
  ) {
    this.front = initial;
    this.back = null;
    this.visible = count;
    if (count > SYNC_THRESHOLD) this.startWorker();
  }

  private startWorker(): void {
    try {
      const worker = new SortWorker();
      worker.onmessage = (e: MessageEvent<SortResponse>) => this.onWorkerResult(e.data);
      worker.onerror = (e) => {
        console.warn("[splat-sort] worker failed, falling back to main thread", e.message);
        this.stopWorker();
        this.inFlight = false;
        this.lastRow = null;
        this.pending = null;
        this.onApplied?.();
      };
      // The worker needs its own copy (main thread keeps centers for picking); transfer it.
      const centers = this.centers.slice(0, this.count * 3);
      const init: SortRequest = { type: "init", centers, count: this.count, bounds: this.bounds };
      worker.postMessage(init, [centers.buffer]);
      this.worker = worker;
      this.back = new Float32Array(this.count);
      this.mode = "worker";
    } catch (err) {
      console.warn("[splat-sort] worker unavailable, using main thread", err);
      this.stopWorker();
    }
  }

  private stopWorker(): void {
    this.worker?.terminate();
    this.worker = null;
    this.mode = "main-thread";
  }

  private needsSort(row: Row): boolean {
    const last = this.lastRow;
    if (!last) return true;
    const rotated = Math.abs(last[0] - row[0]) >= DIR_EPS || Math.abs(last[1] - row[1]) >= DIR_EPS || Math.abs(last[2] - row[2]) >= DIR_EPS;
    if (rotated) return true;
    // Same view direction ⇒ same order. Moving back (z offset decreasing) can only matter
    // when the previous pass culled splats behind the camera.
    return this.visible < this.count && last[3] - row[3] > BEHIND_CAMERA_Z;
  }

  /** Requests a depth order for `row`. Main-thread mode applies it before returning. */
  request(row: Row): void {
    if (this.worker) {
      if (this.inFlight || !this.back) {
        this.pending = row;
        return;
      }
      if (!this.needsSort(row)) {
        this.pending = null;
        return;
      }
      this.inFlight = true;
      this.pending = null;
      this.lastRow = row;
      const out = this.back;
      this.back = null;
      const msg: SortRequest = { type: "sort", id: ++this.seq, viewRow: row, out };
      this.worker.postMessage(msg, [out.buffer]);
      return;
    }
    if (!this.needsSort(row)) {
      this.pending = null;
      return;
    }
    this.lastRow = row;
    this.pending = null;
    this.scratch ??= createScratch(this.count);
    this.visible = sortSplats(this.centers, this.count, row, this.front, this.scratch, this.bounds);
    this.apply(this.front, this.visible);
  }

  private onWorkerResult(res: SortResponse): void {
    this.inFlight = false;
    if (!this.worker) return;
    if (res.visible >= 0) {
      const shown = this.front;
      this.front = res.indices;
      this.back = shown;
      this.visible = res.visible;
      this.apply(this.front, this.visible);
      this.onApplied?.();
    } else {
      this.back = res.indices;
    }
    if (this.pending) {
      const next = this.pending;
      this.pending = null;
      if (this.needsSort(next)) this.request(next);
    }
  }

  dispose(): void {
    this.stopWorker();
    this.onApplied = null;
  }
}
