/**
 * KeepSpace Worker API client.
 * - Base URL discovery: `?api=` → VITE_API_BASE_URL → same origin (when served by the Worker)
 *   → http://127.0.0.1:8787 (Vite dev / file://).
 * - Auth bootstrap: `GET /api/pairing/info` works without a token from localhost; the returned
 *   token is attached as `X-KeepSpace-Token` to every later call. Remote LAN browsers can pass
 *   `?token=` once (persisted in localStorage).
 * Worker API 客户端：自动发现地址、本机免 Token 引导配对、统一错误信封解析。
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

export class ApiClient {
  baseUrl: string;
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

  /** Probes candidate URLs without clobbering `this.baseUrl` until `/api/health` succeeds. */
  async discover(): Promise<HealthInfo> {
    let lastErr: unknown = null;
    const prevBase = this.baseUrl;
    const baseCandidates = candidateBaseUrls(this.preferred);
    const desktopUrl = isTauriDesktop() ? await getDesktopWorkerUrl() : null;
    const candidates = desktopUrl
      ? [...new Set(this.preferred ? [trimSlash(this.preferred), trimSlash(desktopUrl), ...baseCandidates] : [trimSlash(desktopUrl), ...baseCandidates])]
      : baseCandidates;
    for (const candidate of candidates) {
      try {
        const health = await this.request<HealthInfo>("/api/health", { auth: false, timeoutMs: 2500, baseUrl: candidate });
        this.baseUrl = candidate;
        safeStorage()?.setItem(BASE_KEY, candidate);
        return health;
      } catch (err) {
        lastErr = err;
      }
    }
    this.baseUrl = this.preferred ?? prevBase;
    throw lastErr instanceof ApiError ? lastErr : new ApiError(0, "ERR_OFFLINE", "Worker unreachable");
  }

  /** Remembers a user-chosen node address (`keepspace.apiBase`) and tries it first next time. */
  preferBase(url: string): void {
    this.preferred = trimSlash(url);
    this.baseUrl = this.preferred;
    safeStorage()?.setItem(BASE_KEY, this.preferred);
  }

  /** Bootstraps pairing info (and the token on localhost). */
  async bootstrap(): Promise<PairingInfo> {
    const info = await this.request<PairingInfo>("/api/pairing/info", { timeoutMs: 5000 });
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
    let res: Response;
    try {
      res = await fetch(`${opts.baseUrl ?? this.baseUrl}${path}`, {
        method: opts.method ?? "GET",
        headers,
        body,
        credentials: "same-origin",
        signal: ctrl.signal,
      });
    } catch (err) {
      const aborted = opts.signal?.aborted;
      throw new ApiError(0, aborted ? "ERR_ABORTED" : "ERR_OFFLINE", aborted ? "Request aborted" : `Worker unreachable (${String(err)})`);
    } finally {
      window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    const text = await res.text();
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
      throw new ApiError(res.status, env?.code ?? `HTTP_${res.status}`, env?.message ?? res.statusText, env?.details ?? {});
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
  /**
   * Permanently deletes `vault/{id}/`. Rejects with `409 ERR_SPACE_BUSY` while a
   * reconstruction job still targets the space (CONTRACTS §2.5).
   */
  deleteSpace(id: string): Promise<{ deleted: boolean; space_id: string }> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}`, { method: "DELETE" });
  }
  savePins(id: string, pins: MemoryPin[]): Promise<SpaceDetail> {
    return this.request(`/api/spaces/${encodeURIComponent(id)}/pins`, { method: "PATCH", json: { pins } });
  }
  uploadAttachment(id: string, file: File): Promise<AttachmentResponse> {
    const form = new FormData();
    form.append("file", file, file.name);
    return this.request(`/api/spaces/${encodeURIComponent(id)}/attachments`, { method: "POST", body: form, timeoutMs: 120_000 });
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
  uploadInit(req: UploadInitRequest): Promise<UploadInitResponse> {
    return this.request("/api/uploads/init", { method: "POST", json: req });
  }
  uploadStatus(uploadId: string): Promise<UploadStatus> {
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}`);
  }
  uploadChunk(uploadId: string, index: number, data: ArrayBuffer, sha256: string, signal?: AbortSignal): Promise<{ received_chunks: number[] }> {
    const opts: RequestOptions = {
      method: "PUT",
      body: data,
      headers: { "Content-Type": "application/octet-stream", "X-Chunk-SHA256": sha256 },
      timeoutMs: 120_000,
    };
    if (signal) opts.signal = signal;
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}/chunk/${index}`, opts);
  }
  uploadComplete(uploadId: string, sha256: string): Promise<UploadCompleteResponse> {
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, { method: "POST", json: { sha256 }, timeoutMs: 300_000 });
  }
}
