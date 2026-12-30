/**
 * Resumable 5 MiB chunked uploader: init → chunk × N (X-Chunk-SHA256) → complete (file SHA-256).
 * The upload_id is remembered per file (name+size+mtime) so a reload or network drop resumes
 * from the chunks the Worker already has. Network failures pause and retry with backoff.
 * 断点续传分片上传：安全访问 localStorage、全链路透传 AbortSignal、清理计时器与媒体元素。
 */
import { ApiError, type ApiClient } from "./client";
import { createIncrementalSha256, sha256Hex } from "./sha256";
import type { EngineName, UploadCompleteResponse, UploadInitRequest } from "./types";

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

export function uploadConfirmation(result: UploadCompleteResponse, engine?: EngineName | null) {
  const demo = engine === "mock";
  if (!result.archived || result.status === "UNAVAILABLE") {
    return { warning: true, message: "无法确认电脑上的原片，请保留本地视频并检查节点" };
  }
  switch (result.status) {
    case "QUEUED":
      return { warning: false, message: demo ? "原片已保存，演示任务正在排队" : "原片已保存，重建任务正在排队" };
    case "EXTRACTING": case "SFM": case "TRAINING": case "EXPORTING":
      return { warning: false, message: demo ? "原片已保存，正在生成演示模型" : "原片已保存，重建正在进行中" };
    case "COMPLETED":
      return { warning: false, message: demo ? "原片已保存，演示模型已发布" : "原片已保存，空间已发布" };
    case "FAILED": case "CANCELLED": case "RECOVERY_REQUIRED": {
      const state = result.status === "FAILED" ? "任务失败" : result.status === "CANCELLED" ? "任务已取消" : "没有运行中的任务";
      return { warning: true, message: `原片已保存，${state}。可在「待恢复原片」中重试` };
    }
    default:
      return { warning: true, message: "原片已保存，暂时无法确认重建状态" };
  }
}

export async function resumeKey(node: string, f: File, meta: UploadMeta): Promise<string> {
  const hash = await createIncrementalSha256();
  hash.update(new TextEncoder().encode(JSON.stringify([node, f.name, f.size, f.lastModified, meta])).buffer as ArrayBuffer);
  hash.update(await f.slice(0, 65536).arrayBuffer());
  hash.update(await f.slice(Math.max(0, f.size - 65536)).arrayBuffer());
  return "keepspace.upload.v2:" + hash.hex();
}

function savedSession(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function rememberSession(key: string, id: string): void {
  try { window.localStorage.setItem(key, id); }
  catch { /* A full or disabled storage area should not abort a live transfer. */ }
}

function forgetSession(key: string, id: string): void {
  try {
    if (savedSession(key) === id) window.localStorage.removeItem(key);
  } catch { /* A later replay is idempotent. */ }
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
  private key = "";
  private discardOnCancel = false;
  private readonly target: string;
  private readonly origin: string;

  constructor(
    private readonly api: ApiClient,
    readonly file: File,
    private readonly meta: UploadMeta,
    private readonly onProgress: (p: UploadProgress) => void,
  ) {
    this.origin = api.baseUrl;
    this.target = api.nodeId ?? api.baseUrl;
    this.progress = {
      phase: "preparing",
      sentBytes: 0,
      totalBytes: file.size,
      chunk: 0,
      totalChunks: Math.max(1, Math.ceil(file.size / CHUNK_SIZE)),
      resumed: false,
    };
  }

  cancel(discardPartial = false): void {
    this.discardOnCancel ||= discardPartial;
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
        if (this.ctrl.signal.aborted) throw new ApiError(0, "ERR_ABORTED", "Upload cancelled");
        if (this.target !== (this.api.nodeId ?? this.api.baseUrl) || this.origin !== this.api.baseUrl) throw new Error("已切换节点，上传已暂停");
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

  private async openSession(): Promise<{ uploadId: string; chunkSize: number; total: number; have: Set<number>; warnings: string[]; committed: boolean }> {
    const key = this.key;
    const saved = savedSession(key);
    if (saved) {
      try {
        const s = await this.api.uploadStatus(saved, this.ctrl.signal);
        if (s.upload_id !== saved) throw new Error("无法确认原上传会话，请保留视频并检查节点");
        if ((s.status === "uploading" || s.status === "completed") && s.total_size === this.file.size) {
          return { uploadId: s.upload_id, chunkSize: s.chunk_size, total: s.total_chunks,
            have: new Set(s.received_chunks), warnings: [], committed: s.status === "completed" };
        }
      } catch (err) {
        if (this.ctrl.signal.aborted) throw err;
        if (!(err instanceof ApiError) || ![404, 410].includes(err.status)) throw err;
      }
      forgetSession(key, saved);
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
    rememberSession(key, init.upload_id);
    return { uploadId: init.upload_id, chunkSize: init.chunk_size, total: init.total_chunks,
      have: new Set(init.received_chunks), warnings: init.warnings, committed: false };
  }

  async start(): Promise<UploadCompleteResponse> {
    let unfinished: string | null = null;
    let sessionId: string | null = null;
    try {
      this.key = await resumeKey(this.target, this.file, this.meta);
      const session = await this.withRetry(() => this.openSession());
      const { uploadId, chunkSize, total, have, committed } = session;
      if (!uploadId || !Number.isSafeInteger(chunkSize) || chunkSize < 1024 || chunkSize > 20 * 1024 * 1024 ||
          total !== Math.ceil(this.file.size / chunkSize) || [...have].some(i => !Number.isSafeInteger(i) || i < 0 || i >= total)) {
        throw new Error("分片信息不一致，请检查电脑节点后重试");
      }
      sessionId = uploadId;
      if (!committed) unfinished = uploadId;
      const resumed = have.size > 0;
      this.emit({ phase: "uploading", totalChunks: total, resumed, warnings: session.warnings });
      const fileHash = await createIncrementalSha256();
      let sent = 0;
      for (let i = 0; i < total; i++) {
        if (this.ctrl.signal.aborted) throw new ApiError(0, "ERR_ABORTED", "Upload cancelled");
        const start = i * chunkSize;
        const buf = await this.file.slice(start, Math.min(this.file.size, start + chunkSize)).arrayBuffer();
        fileHash.update(buf);
        if (!committed && !have.has(i)) {
          const chunkHash = await sha256Hex(buf);
          await this.withRetry(() => this.api.uploadChunk(uploadId, i, buf, chunkHash, this.ctrl.signal));
        }
        sent += buf.byteLength;
        this.emit({ sentBytes: sent, chunk: i + 1 });
      }
      if (this.ctrl.signal.aborted) throw new ApiError(0, "ERR_ABORTED", "Upload cancelled");
      unfinished = null;
      this.emit({ phase: "finalizing", message: "校验并合并分片…" });
      const digest = fileHash.hex();
      const done = await this.withRetry(async () => {
        if (committed) {
          try {
            return await this.api.uploadReceipt(uploadId, this.ctrl.signal);
          } catch (e) {
            // Preview 2 exposes only the idempotent completion endpoint.
            if (!(e instanceof ApiError) || ![404, 405].includes(e.status)) throw e;
          }
        }
        return this.api.uploadComplete(uploadId, digest, this.ctrl.signal);
      });
      if (done?.upload_id !== uploadId || done.sha256 !== digest || !done.job_id || !done.space_id ||
          this.target !== (this.api.nodeId ?? this.api.baseUrl) || this.origin !== this.api.baseUrl) {
        throw new Error("电脑尚未确认原片归档。请保留原片，检查节点后重试。");
      }
      const confirmation = uploadConfirmation(done, this.meta.engine);
      if (done.archived !== true || done.status === "UNAVAILABLE") {
        // A matching, explicitly closed receipt cannot accept chunks ever again.
        // Never automatically re-upload if the response was merely incomplete.
        if (done.status === "UNAVAILABLE" && done.archived === false) forgetSession(this.key, uploadId);
        throw new Error(confirmation.message);
      }
      forgetSession(this.key, uploadId);
      this.emit({ phase: "done", message: confirmation.message });
      return done;
    } catch (err) {
      if (sessionId && err instanceof ApiError && err.code === "ERR_CHECKSUM_MISMATCH") forgetSession(this.key, sessionId);
      if (this.ctrl.signal.aborted) {
        this.emit({ phase: "cancelled", message: "已取消上传" });
        if (unfinished && this.discardOnCancel && this.origin === this.api.baseUrl &&
            this.target === (this.api.nodeId ?? this.api.baseUrl)) {
          try {
            const reply = await this.api.cancelUpload(unfinished);
            if (reply.cancelled === true && reply.upload_id === unfinished) forgetSession(this.key, unfinished);
          } catch { /* Offline, old Worker, or already archived. Keep the receipt for recovery. */ }
        }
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
    // Reject oversize containers locally, even at 180.01 s. Round only in the label.
    v.onloadedmetadata = () => done(Number.isFinite(v.duration) ? v.duration : null);
    v.onerror = () => done(null);
    timer = window.setTimeout(() => done(null), 4000);
    v.src = url;
  });
}
