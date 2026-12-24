/**
 * Resumable 5 MiB chunked uploader: init → chunk × N (X-Chunk-SHA256) → complete (file SHA-256).
 * The upload_id is remembered per file (name+size+mtime) so a reload or network drop resumes
 * from the chunks the Worker already has. Network failures pause and retry with backoff.
 * 断点续传分片上传：安全访问 localStorage、全链路透传 AbortSignal、清理计时器与媒体元素。
 */
import { ApiError, type ApiClient } from "./client";
import { createIncrementalSha256, sha256Hex } from "./sha256";
import type { UploadCompleteResponse, UploadInitRequest } from "./types";

export const CHUNK_SIZE = 5 * 1024 * 1024;
const MAX_ATTEMPTS = 6;

export type UploadPhase = "preparing" | "uploading" | "paused" | "finalizing" | "done" | "error" | "cancelled";

export interface UploadProgress {
  phase: UploadPhase;
  sentBytes: number;
  totalBytes: number;
  chunk: number;
  totalChunks: number;
  resumed: boolean;
  message?: string;
  warnings?: string[];
}

export type UploadMeta = Omit<UploadInitRequest, "filename" | "total_size" | "chunk_size" | "sha256">;

const resumeKey = (f: File): string => `keepspace.upload:${f.name}:${f.size}:${f.lastModified}`;

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ApiError(0, "ERR_ABORTED", "Upload cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      window.clearTimeout(t);
      reject(new ApiError(0, "ERR_ABORTED", "Upload cancelled"));
    };
    const t = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class ChunkedUpload {
  private readonly ctrl = new AbortController();
  private progress: UploadProgress;

  constructor(
    private readonly api: ApiClient,
    readonly file: File,
    private readonly meta: UploadMeta,
    private readonly onProgress: (p: UploadProgress) => void,
  ) {
    this.progress = {
      phase: "preparing",
      sentBytes: 0,
      totalBytes: file.size,
      chunk: 0,
      totalChunks: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
      resumed: false,
    };
  }

  cancel(): void {
    this.ctrl.abort();
    this.emit({ phase: "cancelled", message: "已取消上传" });
  }

  private emit(patch: Partial<UploadProgress>): void {
    this.progress = { ...this.progress, ...patch };
    this.onProgress(this.progress);
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const out = await fn();
        if (this.progress.phase === "paused") this.emit({ phase: "uploading", message: "" });
        return out;
      } catch (err) {
        const retriable = err instanceof ApiError && err.code !== "ERR_ABORTED" && err.code !== "ERR_INSUFFICIENT_DISK"
          && (err.offline || (err.status >= 500 && err.status !== 501 && err.status !== 507));
        if (!retriable || attempt >= MAX_ATTEMPTS || this.ctrl.signal.aborted) throw err;
        this.emit({ phase: "paused", message: "已暂停（等待网络）…" });
        await sleep(Math.min(15_000, 1000 * 2 ** (attempt - 1)), this.ctrl.signal);
      }
    }
  }

  private async openSession(): Promise<{ uploadId: string; chunkSize: number; total: number; have: Set<number>; warnings: string[] }> {
    const key = resumeKey(this.file);
    const storage = safeStorage();
    const saved = storage?.getItem(key);
    if (saved) {
      try {
        const s = await this.api.uploadStatus(saved, this.ctrl.signal);
        if (s.status === "uploading" && s.total_size === this.file.size) {
          return { uploadId: s.upload_id, chunkSize: s.chunk_size, total: s.total_chunks, have: new Set(s.received_chunks), warnings: [] };
        }
      } catch (err) {
        if (this.ctrl.signal.aborted) throw err;
        /* expired or unknown → start fresh */
      }
      storage?.removeItem(key);
    }
    const init = await this.api.uploadInit(
      {
        ...this.meta,
        filename: this.file.name,
        total_size: this.file.size,
        chunk_size: CHUNK_SIZE,
        sha256: null,
      },
      this.ctrl.signal,
    );
    storage?.setItem(key, init.upload_id);
    return { uploadId: init.upload_id, chunkSize: init.chunk_size, total: init.total_chunks, have: new Set(init.received_chunks), warnings: init.warnings };
  }

  async start(): Promise<UploadCompleteResponse> {
    try {
      const session = await this.withRetry(() => this.openSession());
      const { uploadId, chunkSize, total, have } = session;
      const resumed = have.size > 0;
      this.emit({ phase: "uploading", totalChunks: total, resumed, warnings: session.warnings });
      const fileHash = await createIncrementalSha256();
      let sent = 0;
      for (let i = 0; i < total; i++) {
        if (this.ctrl.signal.aborted) throw new ApiError(0, "ERR_ABORTED", "Upload cancelled");
        const start = i * chunkSize;
        const buf = await this.file.slice(start, Math.min(this.file.size, start + chunkSize)).arrayBuffer();
        fileHash.update(buf);
        if (!have.has(i)) {
          const chunkHash = await sha256Hex(buf);
          await this.withRetry(() => this.api.uploadChunk(uploadId, i, buf, chunkHash, this.ctrl.signal));
        }
        sent += buf.byteLength;
        this.emit({ sentBytes: sent, chunk: i + 1 });
      }
      this.emit({ phase: "finalizing", message: "校验并合并分片…" });
      const digest = fileHash.hex();
      const done = await this.withRetry(() => this.api.uploadComplete(uploadId, digest, this.ctrl.signal));
      safeStorage()?.removeItem(resumeKey(this.file));
      this.emit({ phase: "done", message: "上传完成，已加入重建队列" });
      return done;
    } catch (err) {
      if (this.ctrl.signal.aborted) {
        this.emit({ phase: "cancelled", message: "已取消上传" });
      } else {
        const msg = err instanceof ApiError ? `${err.code}: ${err.message}` : String(err);
        this.emit({ phase: "error", message: msg });
      }
      throw err;
    }
  }
}

/** Reads video duration from metadata (null when the browser cannot decode the container). */
export function probeVideoDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    let settled = false;
    let timer = 0;
    const done = (d: number | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      v.onloadedmetadata = null;
      v.onerror = null;
      v.removeAttribute("src");
      v.load();
      URL.revokeObjectURL(url);
      resolve(d);
    };
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null);
    v.onerror = () => done(null);
    timer = window.setTimeout(() => done(null), 4000);
    v.src = url;
  });
}
