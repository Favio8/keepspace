/**
 * KeepSpace Worker API client.
 * - Base URL discovery: concurrent candidate probing (aborting losing probes) with an optional
 *   fast 500 ms `desktopOnly` probe during Tauri cold-start.
 * - Auth bootstrap: `GET /api/pairing/info` works without a token from localhost; the returned
 *   token is attached as `X-KeepSpace-Token` to every later call.
 * Worker API 客户端：并发节点探测、本机免 Token 引导配对、统一错误信封解析。
 */
import type { MemoryPin } from "../bridge/protocol";
import { getDesktopWorkerUrl, isTauriDesktop } from "../desktop/tauriBridge";
import { signVaultRelativePath } from "./hmac";
import type {
  ApiErrorBody,
  AttachmentResponse,
  HealthInfo,
  JobStatus,
  PairingInfo,
  ReconstructRequest,
  RemoteAccessStatus,
  RemoteSettingsPatch,
  SpaceDetail,
  SpacePatch,
  SpaceSummary,
  UploadCompleteResponse,
  UploadInitRequest,
  UploadInitResponse,
  UploadStatus,
} from "./types";

export const DEFAULT_WORKER_URL = "http://127.0.0.1:8787";
const TOKEN_KEY = "keepspace.token";
const BASE_KEY = "keepspace.apiBase";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** Worker unreachable (network error / timeout), as opposed to an HTTP error response. */
  get offline(): boolean {
    return this.status === 0;
  }
}

const trimSlash = (s: string): string => s.replace(/\/+$/, "");

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Normalizes a user-typed node address ("192.168.1.8:8787" → "http://192.168.1.8:8787"). */
export function normalizeBaseUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return trimSlash(`${u.origin}${u.pathname === "/" ? "" : u.pathname}`);
  } catch {
    return null;
  }
}

/** Ordered candidate base URLs; the first one answering /api/health wins. */
export function candidateBaseUrls(preferred?: string | null): string[] {
  const out: string[] = [];
  if (preferred) out.push(preferred);
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("api");
  if (fromQuery) out.push(fromQuery);
  const fromEnv = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (fromEnv) out.push(fromEnv);
  const remembered = safeStorage()?.getItem(BASE_KEY);
  const isTauriOrigin = window.location.hostname === "tauri.localhost" || window.location.protocol === "tauri:";
  if (!import.meta.env.DEV && !isTauriOrigin && !isTauriDesktop() && /^https?:$/.test(window.location.protocol)) out.push(window.location.origin);
  if (remembered) out.push(remembered);
  out.push(DEFAULT_WORKER_URL);
  return [...new Set(out.map(trimSlash))];
}

interface RequestOptions {
  method?: string;
  body?: BodyInit | null;
  json?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  auth?: boolean;
  signal?: AbortSignal;
  baseUrl?: string;
}

export interface DiscoverOptions {
  desktopOnly?: boolean;
  signal?: AbortSignal;
}

export class ApiClient {
  baseUrl: string;
  nodeId?: string;
  token: string | null;
  /** Address the user typed in the offline panel: probed before every other candidate. */
  private preferred: string | null = null;

  constructor(baseUrl = DEFAULT_WORKER_URL) {
    this.baseUrl = trimSlash(baseUrl);
    const params = new URLSearchParams(window.location.search);
    const queryToken = params.get("token");
    if (queryToken) safeStorage()?.setItem(TOKEN_KEY, queryToken);
    this.token = queryToken ?? safeStorage()?.getItem(TOKEN_KEY) ?? null;
  }

  /**
   * Probes candidate URLs concurrently without clobbering `this.baseUrl` until `/api/health`
   * succeeds, aborting losing probes immediately. Pass `{ desktopOnly: true }` during Tauri
   * cold-start for a fast 500 ms local desktop probe only.
   */
  async discover(opts: DiscoverOptions = {}): Promise<HealthInfo> {
    const prevBase = this.baseUrl;
    const desktopUrl = isTauriDesktop() ? await getDesktopWorkerUrl() : null;

    if (opts.desktopOnly) {
      const target = trimSlash(desktopUrl ?? DEFAULT_WORKER_URL);
      try {
        const reqOpts: RequestOptions = { auth: false, timeoutMs: 500, baseUrl: target };
        if (opts.signal) reqOpts.signal = opts.signal;
        const health = await this.request<HealthInfo>("/api/health", reqOpts);
        this.baseUrl = target;
        safeStorage()?.setItem(BASE_KEY, target);
        return health;
      } catch (err) {
        this.baseUrl = this.preferred ?? prevBase;
        throw err instanceof ApiError ? err : new ApiError(0, "ERR_OFFLINE", "Worker unreachable");
      }
    }

    const baseCandidates = candidateBaseUrls(this.preferred);
    const candidates = desktopUrl
      ? [
          ...new Set(
            this.preferred
              ? [trimSlash(this.preferred), trimSlash(desktopUrl), ...baseCandidates]
              : [trimSlash(desktopUrl), ...baseCandidates],
          ),
        ]
      : baseCandidates;

    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      try {
        const reqOpts: RequestOptions = { auth: false, timeoutMs: 2500, baseUrl: candidate };
        if (opts.signal) reqOpts.signal = opts.signal;
        const health = await this.request<HealthInfo>("/api/health", reqOpts);
        this.baseUrl = candidate;
        safeStorage()?.setItem(BASE_KEY, candidate);
        return health;
      } catch (err) {
        this.baseUrl = this.preferred ?? prevBase;
        throw err instanceof ApiError ? err : new ApiError(0, "ERR_OFFLINE", "Worker unreachable");
      }
    }

    // Concurrent probing preserving strict candidate priority order: record each outcome and
    // resolve with the highest-priority healthy candidate once all higher-priority probes finish.
    const ctrls = candidates.map(() => new AbortController());
    const abortAll = (): void => {
      for (let i = 0; i < ctrls.length; i++) ctrls[i]!.abort();
    };
    if (opts.signal?.aborted) {
      abortAll();
      this.baseUrl = this.preferred ?? prevBase;
      throw new ApiError(0, "ERR_ABORTED", "Request aborted");
    }

    let onExtAbort: (() => void) | null = null;
    try {
      const winner = await new Promise<{ candidate: string; health: HealthInfo }>((resolve, reject) => {
        type ProbeOutcome = { ok: true; health: HealthInfo } | { ok: false; err: unknown };
        const results: Array<ProbeOutcome | undefined> = new Array(candidates.length);
        let settled = false;

        const evaluate = (): void => {
          if (settled) return;
          if (opts.signal?.aborted) {
            settled = true;
            abortAll();
            reject(new ApiError(0, "ERR_ABORTED", "Request aborted"));
            return;
          }
          let lastErr: unknown = null;
          for (let i = 0; i < candidates.length; i++) {
            const r = results[i];
            if (!r) return; // wait for higher-priority candidate
            if (r.ok) {
              settled = true;
              for (let j = i + 1; j < ctrls.length; j++) ctrls[j]!.abort();
              resolve({ candidate: candidates[i]!, health: r.health });
              return;
            }
            lastErr = r.err;
          }
          settled = true;
          reject(lastErr);
        };

        onExtAbort = (): void => {
          abortAll();
          if (!settled) {
            settled = true;
            reject(new ApiError(0, "ERR_ABORTED", "Request aborted"));
          }
        };
        opts.signal?.addEventListener("abort", onExtAbort, { once: true });

        candidates.forEach((candidate, idx) => {
          void this.request<HealthInfo>("/api/health", {
            auth: false,
            timeoutMs: 2500,
            baseUrl: candidate,
            signal: ctrls[idx]!.signal,
          }).then(
            (health) => {
              results[idx] = { ok: true, health };
              for (let j = idx + 1; j < ctrls.length; j++) ctrls[j]!.abort();
              evaluate();
            },
            (err) => {
              results[idx] = { ok: false, err };
              evaluate();
            },
          );
        });
      });
      this.baseUrl = winner.candidate;
      safeStorage()?.setItem(BASE_KEY, winner.candidate);
      return winner.health;
    } catch (err) {
      this.baseUrl = this.preferred ?? prevBase;
      throw err instanceof ApiError ? err : new ApiError(0, "ERR_OFFLINE", "Worker unreachable");
    } finally {
      if (onExtAbort) opts.signal?.removeEventListener("abort", onExtAbort);
    }
  }

  /** Remembers a user-chosen node address (`keepspace.apiBase`) and tries it first next time. */
  preferBase(url: string): void {
    this.preferred = trimSlash(url);
    this.baseUrl = this.preferred;
    safeStorage()?.setItem(BASE_KEY, this.preferred);
  }

  /** Clears any user-chosen preferred node and resets baseUrl to the local fallback. */
  clearPreferred(fallbackUrl?: string): void {
    this.preferred = null;
    safeStorage()?.removeItem(BASE_KEY);
    this.baseUrl = trimSlash(fallbackUrl ?? DEFAULT_WORKER_URL);
  }

  /** Bootstraps pairing info (and the token on localhost). */
  async bootstrap(): Promise<PairingInfo> {
    const info = await this.request<PairingInfo>("/api/pairing/info", { timeoutMs: 5000 });
    this.nodeId = info.node_id;
    if (info.token) this.setToken(info.token);
    return info;
  }

  setToken(token: string | null): void {
    this.token = token;
    const s = safeStorage();
    if (token) s?.setItem(TOKEN_KEY, token);
    else s?.removeItem(TOKEN_KEY);
  }

  /** Resolves a Worker-relative path (`/vault/...`) to an absolute URL, signing `/vault/*` when authenticated. */
  url(path: string | null | undefined): string | null {
    if (!path) return null;
    if (/^(https?:|data:|blob:|file:)/i.test(path)) {
      if (this.token && path.startsWith(`${this.baseUrl}/vault/`)) {
        const rel = path.slice(this.baseUrl.length);
        return `${this.baseUrl}${signVaultRelativePath(rel, this.token)}`;
      }
      return path;
    }
    const rel = path.startsWith("/") ? path : `/${path}`;
    const signed = signVaultRelativePath(rel, this.token);
    return `${this.baseUrl}${signed}`;
  }

  vaultFile(spaceId: string, relPath: string): string {
    if (/^(https?:|data:|blob:|\/)/i.test(relPath)) return this.url(relPath) ?? relPath;
    const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
    return this.url(`/vault/${encodeURIComponent(spaceId)}/${clean}`)!;
  }

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    if (opts.signal?.aborted) {
      throw new ApiError(0, "ERR_ABORTED", "Request aborted");
    }
    const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
    if (opts.auth !== false && this.token) headers["X-KeepSpace-Token"] = this.token;
    let body = opts.body ?? null;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      body = JSON.stringify(opts.json);
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30_000);
    const onAbort = (): void => ctrl.abort();
    opts.signal?.addEventListener("abort", onAbort);
    if (opts.signal?.aborted) ctrl.abort();
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${opts.baseUrl ?? this.baseUrl}${path}`, {
        method: opts.method ?? "GET",
        headers,
        body,
        credentials: "same-origin",
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (err) {
      const aborted = opts.signal?.aborted;
      throw new ApiError(
        0,
        aborted ? "ERR_ABORTED" : "ERR_OFFLINE",
        aborted ? "Request aborted" : `Worker unreachable (${String(err)})`,
      );
    } finally {
      window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const env = (data as ApiErrorBody | null)?.error;
      throw new ApiError(
        res.status,
        env?.code ?? `HTTP_${res.status}`,
        env?.message ?? res.statusText,
        env?.details ?? {},
      );
    }
    return data as T;
  }

  // ---- Health & pairing ----
  health(): Promise<HealthInfo> {
    return this.request("/api/health", { auth: false, timeoutMs: 4000 });
  }
  pairingInfo(): Promise<PairingInfo> {
    return this.request("/api/pairing/info", { timeoutMs: 5000 });
  }

  // ---- Remote access & keep-awake (CONTRACTS §2.2) ----
  remoteStatus(): Promise<RemoteAccessStatus> {
    return this.request("/api/remote/status", { timeoutMs: 5000 });
  }
  startTunnel(): Promise<RemoteAccessStatus> {
    return this.request("/api/remote/tunnel/start", { method: "POST", timeoutMs: 35_000 });
  }
  stopTunnel(): Promise<RemoteAccessStatus> {
    return this.request("/api/remote/tunnel/stop", { method: "POST", timeoutMs: 15_000 });
  }
  installCloudflared(): Promise<RemoteAccessStatus> {
    return this.request("/api/remote/cloudflared/install", { method: "POST", timeoutMs: 180_000 });
  }
  updateRemoteSettings(patch: RemoteSettingsPatch): Promise<RemoteAccessStatus> {
    return this.request("/api/remote/settings", { method: "PATCH", json: patch, timeoutMs: 10_000 });
  }

  // ---- Spaces ----
  async listSpaces(q?: string): Promise<SpaceSummary[]> {
    const qs = q ? `?q=${encodeURIComponent(q)}` : "";
    const res = await this.request<{ spaces: SpaceSummary[]; total: number }>(`/api/spaces${qs}`);
    return res.spaces;
  }
  getSpace(id: string): Promise<SpaceDetail> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}`);
  }
  patchSpace(id: string, patch: SpacePatch): Promise<SpaceDetail> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}`, { method: "PATCH", json: patch });
  }
  deleteSpace(id: string, purgeOriginal = false): Promise<{ deleted: boolean; space_id: string }> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}` + (purgeOriginal ? "?purge_original=true" : ""), {
      method: "DELETE",
    });
  }
  async savePins(
    space: SpaceDetail,
    pins: MemoryPin[],
    reposition?: string,
    draftFrame?: string,
  ): Promise<SpaceDetail> {
    const path = "/api/spaces/" + encodeURIComponent(space.id) + "/pins";
    const old = new Map(space.pins.map((p) => [p.id, p]));
    const next = new Map(pins.map((p) => [p.id, p]));
    const changes = [...new Set([...old.keys(), ...next.keys()])]
      .map((id) => ({
        id,
        before: old.get(id) ?? null,
        after: next.get(id) ?? null,
        source_frame: draftFrame ?? space.coordinate_frame_id ?? "legacy",
        reposition: id === reposition,
      }))
      .filter((op) => op.reposition || JSON.stringify(op.before) !== JSON.stringify(op.after))
      .map((op) => ({
        ...op,
        operation_id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      }));
    const node = this.nodeId;
    const submit = (revision: number) =>
      this.request<SpaceDetail>(path, {
        method: "PATCH",
        json: { base_revision: revision, changes },
      }).then((saved) => {
        if (node !== this.nodeId) throw new Error("节点已切换，请核实保存结果");
        for (const op of changes) {
          const ack = saved.applied_changes?.[op.operation_id];
          if (!ack) throw new Error("节点未确认编辑，请更新电脑节点");
          if (op.reposition && (ack.pin_id !== op.id || saved.unplaced_pins?.[op.id]))
            throw new Error("锚点已变化，请重新定位");
          if (ack.outcome === "kept_remote") throw new Error("另一端修改过这个锚点，已保留最新内容");
        }
        return saved;
      });
    try {
      return await submit(space.revision ?? 0);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "ERR_REVISION_CONFLICT") throw error;
      if (node !== this.nodeId) throw new Error("节点已切换");
      const latest = await this.getSpace(space.id);
      if (node !== this.nodeId || latest.coordinate_frame_id !== space.coordinate_frame_id)
        throw new Error("重建后空间坐标已变化，请重新定位锚点");
      return submit(latest.revision ?? 0);
    }
  }
  uploadAttachment(id: string, file: File): Promise<AttachmentResponse> {
    const form = new FormData();
    form.append("file", file, file.name);
    return this.request(`/api/spaces/${encodeURIComponent(id)}/attachments`, {
      method: "POST",
      body: form,
      timeoutMs: 120_000,
    });
  }
  reconstruct(id: string, req: ReconstructRequest): Promise<{ job_id: string; space_id: string; status: string }> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}/reconstruct`, { method: "POST", json: req });
  }

  // ---- Jobs ----
  async listJobs(limit = 20): Promise<JobStatus[]> {
    const res = await this.request<{ jobs: JobStatus[] }>(`/api/jobs?limit=${limit}`, { timeoutMs: 8000 });
    return res.jobs;
  }
  cancelJob(jobId: string): Promise<{ job_id: string; status: string; message: string }> {
    return this.request(`/api/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE" });
  }

  // ---- Chunked uploads (see uploader.ts for the resumable driver) ----
  uploadInit(req: UploadInitRequest, signal?: AbortSignal): Promise<UploadInitResponse> {
    const opts: RequestOptions = { method: "POST", json: req };
    if (signal) opts.signal = signal;
    return this.request("/api/uploads/init", opts);
  }
  uploadStatus(uploadId: string, signal?: AbortSignal): Promise<UploadStatus> {
    const opts: RequestOptions = {};
    if (signal) opts.signal = signal;
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}`, opts);
  }
  uploadReceipt(uploadId: string, signal?: AbortSignal): Promise<UploadCompleteResponse> {
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}/receipt`, { signal, timeoutMs: 120_000 });
  }
  cancelUpload(uploadId: string): Promise<{ upload_id: string; cancelled: boolean }> {
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: "DELETE", timeoutMs: 3_000 });
  }
  uploadChunk(
    uploadId: string,
    index: number,
    data: ArrayBuffer,
    sha256: string,
    signal?: AbortSignal,
  ): Promise<{ received_chunks: number[] }> {
    const opts: RequestOptions = {
      method: "PUT",
      body: data,
      headers: { "Content-Type": "application/octet-stream", "X-Chunk-SHA256": sha256 },
      timeoutMs: 120_000,
    };
    if (signal) opts.signal = signal;
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}/chunk/${index}`, opts);
  }
  uploadComplete(uploadId: string, sha256: string, signal?: AbortSignal): Promise<UploadCompleteResponse> {
    const opts: RequestOptions = { method: "POST", json: { sha256 }, timeoutMs: 300_000 };
    if (signal) opts.signal = signal;
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, opts);
  }
}
