/** Active chunked uploads shown in the job queue panel. 上传任务状态管理。 */
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api/client";
import type { UploadCompleteResponse } from "../api/types";
import { ChunkedUpload, type UploadMeta, type UploadProgress } from "../api/uploader";

export interface UploadItem {
  key: string;
  filename: string;
  title: string;
  progress: UploadProgress;
}

export type UploadOutcome = UploadCompleteResponse | "cancelled" | "failed" | "duplicate";

export interface UploadsHook {
  items: UploadItem[];
  start(file: File, meta: UploadMeta): Promise<UploadOutcome>;
  cancel(key: string): void;
  dismiss(key: string): void;
}

export function useUploads(api: ApiClient): UploadsHook {
  const [items, setItems] = useState<UploadItem[]>([]);
  const running = useRef(new Map<string, ChunkedUpload>());
  const instanceIds = useRef(new Map<string, number>());
  const timers = useRef(new Map<string, number>());
  const seqRef = useRef(0);

  const clearTimer = useCallback((key: string) => {
    const t = timers.current.get(key);
    if (t !== undefined) {
      window.clearTimeout(t);
      timers.current.delete(key);
    }
  }, []);

  useEffect(() => () => {
    for (const job of running.current.values()) job.cancel();
    running.current.clear();
    for (const t of timers.current.values()) window.clearTimeout(t);
    timers.current.clear();
  }, []);

  const patch = useCallback((key: string, runId: number, progress: UploadProgress) => {
    if (instanceIds.current.get(key) !== runId) return;
    setItems((list) => list.map((it) => (it.key === key ? { ...it, progress } : it)));
  }, []);

  const dismissIfCurrent = useCallback((key: string, expectedId?: number) => {
    if (expectedId !== undefined && instanceIds.current.get(key) !== expectedId) return;
    clearTimer(key);
    setItems((list) => list.filter((it) => it.key !== key));
  }, [clearTimer]);

  const dismiss = useCallback((key: string) => {
    dismissIfCurrent(key);
  }, [dismissIfCurrent]);

  const start = useCallback(
    async (file: File, meta: UploadMeta): Promise<UploadOutcome> => {
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (running.current.has(key)) return "duplicate";
      clearTimer(key);
      const runId = ++seqRef.current;
      instanceIds.current.set(key, runId);
      let cancelled = false;
      const job = new ChunkedUpload(api, file, meta, (p) => {
        if (p.phase === "cancelled") cancelled = true;
        patch(key, runId, p);
      });
      running.current.set(key, job);
      setItems((list) => [
        ...list.filter((it) => it.key !== key),
        {
          key,
          filename: file.name,
          title: meta.title ?? file.name,
          progress: { phase: "preparing", sentBytes: 0, totalBytes: file.size, chunk: 0, totalChunks: 1, resumed: false },
        },
      ]);
      try {
        const res = await job.start();
        if (instanceIds.current.get(key) === runId) {
          clearTimer(key);
          timers.current.set(key, window.setTimeout(() => dismissIfCurrent(key, runId), 2500));
        }
        return res;
      } catch {
        return cancelled ? "cancelled" : "failed";
      } finally {
        if (running.current.get(key) === job) running.current.delete(key);
      }
    },
    [api, clearTimer, dismissIfCurrent, patch],
  );

  const cancel = useCallback((key: string) => {
    const runId = instanceIds.current.get(key);
    // Closing the page keeps a resumable session. Only an explicit cancel
    // requests the Worker to release unfinished chunks and disk reservations.
    running.current.get(key)?.cancel(true);
    clearTimer(key);
    timers.current.set(key, window.setTimeout(() => dismissIfCurrent(key, runId), 1200));
  }, [clearTimer, dismissIfCurrent]);

  return { items, start, cancel, dismiss };
}
