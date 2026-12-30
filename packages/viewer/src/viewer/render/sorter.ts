/**
 * Depth-sort scheduler. Small scenes sort synchronously (lowest latency); large scenes use
 * an inline Blob worker. If the worker cannot start (CSP, file:// origin quirks in some
 * WebViews), it falls back to main-thread sorting transparently.
 *
 * Zero-allocation: two pre-allocated Uint32Array index buffers ping-pong between the GPU VBO
 * (front) and the worker (back) as Transferables. A re-sort is triggered on rotation, backward
 * dolly (revealing previously culled behind-camera splats), or large forward dolly (dropping
 * splats that moved behind the camera).
 * 小场景主线程同步排序；大场景用内联 Worker（双缓冲零分配），支持前后推拉剔除更新。
 */
import SortWorker from "./sortWorker?worker&inline";
import { BEHIND_CAMERA_Z, createScratch, sortSplats, type SortBounds, type SortScratch } from "./sortCore";
import type { SortRequest, SortResponse } from "./sortWorker";

const SYNC_THRESHOLD = 60_000;
// Some WebViews silently suspend a Blob worker, including after a successful first draw.
const SORT_TIMEOUT_MS = 1500;
/**
 * Re-sort once any view-direction component moved by ≥ 0.005 (≈ 0.29° of rotation).
 */
const DIR_EPS = 0.005;

export type Row = [number, number, number, number];

/** Receives the Uint32 index buffer to draw from and how many leading instances are visible. */
export type ApplySorted = (indices: Uint32Array, visible: number) => void;

export class SplatSorter {
  mode: "worker" | "main-thread" = "main-thread";
  /** Invoked after an asynchronous (worker) sort landed, so the engine schedules a redraw. */
  onApplied: (() => void) | null = null;

  private worker: Worker | null = null;
  private scratch: SortScratch | null = null;
  private lastRow: Row | null = null;
  private pending: Row | null = null;
  private inFlight = false;
  private orderTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private visible: number;
  private front: Uint32Array;
  private back: Uint32Array | null;

  constructor(
    private readonly centers: Float32Array,
    private readonly count: number,
    private readonly bounds: SortBounds | null,
    initial: Uint32Array,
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
      this.worker = worker;
      if (typeof worker.postMessage !== "function") {
        this.stopWorker();
        return;
      }
      worker.onmessage = (e: MessageEvent<SortResponse>) => this.onWorkerResult(e.data);
      worker.onerror = worker.onmessageerror = () => this.fallback();
      // The worker needs its own copy (main thread keeps centers for picking); transfer it.
      const centers = this.centers.slice(0, this.count * 3);
      const init: SortRequest = { type: "init", centers, count: this.count, bounds: this.bounds };
      worker.postMessage(init, [centers.buffer]);
      this.back = new Uint32Array(this.count);
      this.mode = "worker";
    } catch (err) {
      console.warn("[splat-sort] worker unavailable, using main thread", err);
      this.stopWorker();
    }
  }

  private stopWorker(): void {
    if (this.orderTimer !== null) clearTimeout(this.orderTimer);
    this.orderTimer = null;
    if (this.worker) {
      this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null;
      this.worker.terminate?.();
    }
    this.worker = null;
    this.back = null;
    this.inFlight = false;
    this.mode = "main-thread";
  }

  private fallback(): void {
    if (!this.worker) return;
    const current = this.pending ?? this.lastRow;
    this.stopWorker();
    this.pending = this.lastRow = null;
    if (current) {
      // The worker only owns the back buffer. The front is still available for a
      // synchronous sort. Never signal readiness before uploading a real order.
      this.request(current);
      this.onApplied?.();
    }
  }

  private needsSort(row: Row): boolean {
    const last = this.lastRow;
    if (!last) return true;
    const rotated = Math.abs(last[0] - row[0]) >= DIR_EPS || Math.abs(last[1] - row[1]) >= DIR_EPS || Math.abs(last[2] - row[2]) >= DIR_EPS;
    if (rotated) return true;
    // Backward dolly (row[3] decreasing): re-sort if behind-camera splats were culled.
    if (this.visible < this.count && last[3] - row[3] > BEHIND_CAMERA_Z) return true;
    // Large forward dolly (row[3] increasing): re-sort to drop newly behind-camera splats.
    const forwardThresh = Math.max(BEHIND_CAMERA_Z, (this.bounds?.radius ?? 2) * 0.25);
    return row[3] - last[3] > forwardThresh;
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
      const id = msg.id;
      this.orderTimer = setTimeout(() => {
        if (this.inFlight && this.seq === id) this.fallback();
      }, SORT_TIMEOUT_MS);
      try {
        this.worker.postMessage(msg, [out.buffer]);
      } catch {
        this.fallback();
      }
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
    if (!this.worker || !this.inFlight || res.id !== this.seq) return;
    if (this.orderTimer !== null) clearTimeout(this.orderTimer);
    this.orderTimer = null;
    this.inFlight = false;
    if (!Number.isSafeInteger(res.visible) || res.visible < 0 || res.visible > this.count || res.indices?.length !== this.count) {
      this.fallback();
      return;
    }
    this.back = this.front;
    this.front = res.indices;
    this.visible = res.visible;
    this.apply(this.front, this.visible);
    this.onApplied?.();
    if (this.pending) {
      const next = this.pending;
      this.pending = null;
      if (this.needsSort(next)) this.request(next);
    }
  }

  dispose(): void {
    this.stopWorker();
    this.pending = this.lastRow = null;
    this.onApplied = null;
  }
}
