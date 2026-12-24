/**
 * Inline sort worker (bundled as a Blob via `?worker&inline`, never fetched from network).
 * Zero per-frame allocations: the main thread transfers one of two pre-allocated Uint32 index
 * buffers with every request and gets the very same buffer back (ping-pong).
 * 内联排序 Worker：随 JS 打包为 Blob；双缓冲 Uint32 Transferable 往返，每帧零分配。
 */
import { createScratch, sortSplats, type SortBounds, type SortScratch } from "./sortCore";

export type SortRequest =
  | { type: "init"; centers: Float32Array; count: number; bounds: SortBounds | null }
  | { type: "sort"; id: number; viewRow: [number, number, number, number]; out: Uint32Array };

export type SortResponse = { type: "sorted"; id: number; indices: Uint32Array; visible: number };

interface WorkerScope {
  onmessage: ((event: MessageEvent<SortRequest>) => void) | null;
  postMessage(message: SortResponse, transfer: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
let centers: Float32Array | null = null;
let count = 0;
let bounds: SortBounds | null = null;
let scratch: SortScratch | null = null;

scope.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === "init") {
    centers = msg.centers;
    count = msg.count;
    bounds = msg.bounds;
    scratch = createScratch(count);
    return;
  }
  const out = msg.out;
  const visible = centers && scratch ? sortSplats(centers, count, msg.viewRow, out, scratch, bounds) : -1;
  scope.postMessage({ type: "sorted", id: msg.id, indices: out, visible }, [out.buffer]);
};
