/** Active chunked uploads shown in the job queue panel. 上传任务状态管理。 */
import { useCallback, useRef, useState } from "preact/hooks";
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

  const patch = useCallback((key: string, progress: UploadProgress) => {
    setItems((list) => list.map((it) => (it.key === key ? { ...it, progress } : it)));
  }, []);

  const dismiss = useCallback((key: string) => {
    running.current.delete(key);
    setItems((list) => list.filter((it) => it.key !== key));
  }, []);

  const start = useCallback(
    async (file: File, meta: UploadMeta): Promise<UploadOutcome> => {
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (running.current.has(key)) return "duplicate";
      let cancelled = false;
      const job = new ChunkedUpload(api, file, meta, (p) => {
        if (p.phase === "cancelled") cancelled = true;
        patch(key, p);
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
        window.setTimeout(() => dismiss(key), 2500);
        return res;
      } catch {
        running.current.delete(key);
        return cancelled ? "cancelled" : "failed";
      }
    },
    [api, dismiss, patch],
  );

  const cancel = useCallback((key: string) => {
    running.current.get(key)?.cancel();
    running.current.delete(key);
    window.setTimeout(() => setItems((list) => list.filter((it) => it.key !== key)), 1200);
  }, []);

  return { items, start, cancel, dismiss };
}
