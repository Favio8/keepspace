import type { DecodeBudget } from "./splatData";
/**
 * Inline decode worker (bundled as a Blob via `?worker&inline`, zero network fetch).
 * Offloads SPZ (fflate gunzip + dequantize), PLY, and .splat decoding off the main thread
 * so 500k–1M splat loads never freeze UI animations or input, transferring typed buffers back
 * with zero copy.
 * 内联解码 Worker：将 SPZ/PLY/SPLAT 解压与解码移至后台线程，零拷贝回传 TypedArray。
 */
import type { SplatFormat } from "../../bridge/protocol";
import { loadPly } from "./plyLoader";
import { loadSplatFile } from "./splatLoader";
import type { SplatData } from "./splatData";
import { loadSpz } from "./spzLoader";

export interface DecodeRequest {
  id: number;
  budget?: DecodeBudget;
  format: SplatFormat;
  buffer: ArrayBuffer;
}

export type DecodeResponse =
  | { type: "ready" }
  | { id: number; ok: true; data: SplatData }
  | { id: number; ok: false; error: string };

interface WorkerScope {
  onmessage: ((event: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(message: DecodeResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { id, format, buffer, budget } = event.data;
  try {
    const data = format === "ply" ? loadPly(buffer, budget) : format === "spz" ? loadSpz(buffer, budget) : loadSplatFile(buffer, budget);
    const transfer: Transferable[] = [
      data.centers.buffer,
      data.scales.buffer,
      data.rotations.buffer,
      data.colors.buffer,
    ];
    if (data.sh) transfer.push(data.sh.buffer);
    scope.postMessage({ id, ok: true, data }, transfer);
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};

scope.postMessage({ type: "ready" });
