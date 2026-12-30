/**
 * Typed HTTP client for every Worker endpoint in docs/CONTRACTS.md §2.
 * - Sends `X-KeepSpace-Token` on every request.
 * - Every call has a timeout (AbortController).
 * - Non-2xx responses are parsed from the standard error envelope into `ApiError`.
 * - Network failures surface as `ApiError` with code `ERR_NETWORK` / `ERR_TIMEOUT`, so callers
 *   can treat "offline" as a normal state instead of an exception popup.
 */
import type {
  ApiErrorEnvelope,
  AttachmentUploadResponse,
  EngineName,
  HealthResponse,
  JobCancelResponse,
  JobListResponse,
  JobState,
  JobStatus,
  PairingInfo,
  PinsPatchRequest,
  ReconstructRequest,
  ReconstructResponse,
  SpaceDetail,
  SpaceDeleteResponse,
  SpaceListResponse,
  SpacePatchRequest,
  UploadChunkResponse,
  UploadCompleteResponse,
  UploadInitRequest,
  UploadInitResponse,
  UploadStatusResponse,
} from '../types/contracts';
import type { NodeCredentials } from '../types/local';
import { hmacSha256Hex } from '../utils/sha256';

export const DEFAULT_TIMEOUT_MS = 15000;
export const PAIRING_TIMEOUT_MS = 3000;
export const CHUNK_TIMEOUT_MS = 120000;

export type ClientErrorCode =
  | 'ERR_NETWORK'
  | 'ERR_TIMEOUT'
  | 'ERR_ABORTED'
  | 'ERR_LOCAL'
  | 'ERR_DOWNLOAD_FAILED'
  | 'ERR_BAD_RESPONSE';

let unauthorizedHandler: (() => void) | null = null;

/** Registers a global callback triggered on HTTP 401 / ERR_UNAUTHORIZED (avoids circular imports). */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** True when the node is simply unreachable (offline / wrong Wi-Fi / Tailscale down). */
  get isNetwork(): boolean {
    return this.code === 'ERR_NETWORK' || this.code === 'ERR_TIMEOUT';
  }

  /** True when the caller explicitly cancelled the request via AbortSignal. */
  get isAborted(): boolean {
    return this.code === 'ERR_ABORTED';
  }
}

function isEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const err = (value as { error?: unknown }).error;
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string';
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  /** Whether HTTP 401 / ERR_UNAUTHORIZED should invoke the global unauthorized handler (default: true). */
  notifyAuthError?: boolean;
  live?: () => boolean;
}

export class ApiClient {
  readonly baseUrl: string;
  readonly nodeId: string | undefined;
  private readonly live?: () => boolean;
  private readonly prefix: string;

  localId(id: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error('空间编号无效');
    return this.prefix + id;
  }

  owns(id: string): boolean {
    return this.prefix ? id.startsWith(this.prefix) : !id.includes('~');
  }

  remoteId(id: string): string {
    if (!this.owns(id)) throw new Error('此空间属于其他电脑，请重新连接原节点');
    return id.slice(this.prefix.length);
  }

  private detail(d: SpaceDetail): SpaceDetail {
    return { ...d, id: this.localId(d.id), base_pins: d.pins };
  }
  private readonly token: string;
  private readonly notifyAuthError: boolean;

  constructor(creds: Pick<NodeCredentials, 'baseUrl' | 'token' | 'nodeId' | 'legacy'>, opts: ApiClientOptions = {}) {
    this.baseUrl = creds.baseUrl.replace(/\/+$/, '');
    this.nodeId = creds.nodeId;
    this.live = opts.live;
    this.prefix = creds.nodeId && !creds.legacy ? creds.nodeId + '~' : '';
    this.token = creds.token;
    this.notifyAuthError = opts.notifyAuthError ?? true;
  }

  /** Absolute URL for a Worker-relative path like `/vault/{id}/scene.ply`. */
  resolve(path: string): string {
    if (/^https?:\/\//i.test(path)) return path;
    return `${this.baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
  }

  /**
   * Time-limited HMAC-SHA256 signed `/vault/*` URL for WebView online loading without exposing
   * the master token in query strings (docs/CONTRACTS.md §2).
   */
  signedVaultUrl(spaceId: string, relPath: string, ttlSec = 3600): string {
    spaceId = this.remoteId(spaceId);
    const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const sig = hmacSha256Hex(this.token, `${spaceId}/${normalizedRel}:${exp}`);
    const encodedRel = normalizedRel.split('/').map(encodeURIComponent).join('/');
    return `${this.baseUrl}/vault/${encodeURIComponent(spaceId)}/${encodedRel}?exp=${exp}&sig=${sig}`;
  }

  authHeaders(): Record<string, string> {
    return { 'X-KeepSpace-Token': this.token };
  }

  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    if (this.live && !this.live()) throw new ApiError(0, 'ERR_ABORTED', '节点已切换');
    if (opts.signal?.aborted) {
      throw new ApiError(0, 'ERR_ABORTED', '请求已取消');
    }
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    let callerAborted = false;
    const onExternalAbort = (): void => {
      callerAborted = true;
      controller.abort();
    };
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const headers: Record<string, string> = { Accept: 'application/json', ...this.authHeaders(), ...opts.headers };
    let body: BodyInit | undefined = opts.body;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(opts.json);
    }
    let res: Response;
    let text: string;
    try {
      res = await fetch(this.resolve(path), { method: opts.method ?? 'GET', headers, body, signal: controller.signal });
      text = await res.text();
    } catch (e) {
      if (callerAborted || opts.signal?.aborted) {
        throw new ApiError(0, 'ERR_ABORTED', '请求已取消');
      }
      const aborted = timedOut || controller.signal.aborted;
      throw new ApiError(
        0,
        aborted ? 'ERR_TIMEOUT' : 'ERR_NETWORK',
        aborted ? `连接超时（${Math.round(timeoutMs / 1000)}s）` : e instanceof Error ? e.message : '网络不可用',
      );
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
    if (this.live && !this.live()) throw new ApiError(0, 'ERR_ABORTED', '节点已切换');
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const err = isEnvelope(data)
        ? new ApiError(res.status, data.error.code, data.error.message, data.error.details ?? {})
        : new ApiError(
            res.status,
            res.status === 401 ? 'ERR_UNAUTHORIZED' : res.status === 429 ? 'ERR_RATE_LIMITED' : 'ERR_BAD_RESPONSE',
            `HTTP ${res.status}`,
          );
      if (this.notifyAuthError && (err.status === 401 || err.code === 'ERR_UNAUTHORIZED')) {
        unauthorizedHandler?.();
      }
      throw err;
    }
    if (data === null) throw new ApiError(res.status, 'ERR_BAD_RESPONSE', '无法解析节点响应');
    return data as T;
  }

  // --- §2.2 health & pairing -------------------------------------------------
  health(timeoutMs = PAIRING_TIMEOUT_MS, signal?: AbortSignal): Promise<HealthResponse> {
    return this.request<HealthResponse>('/api/health', { timeoutMs, signal });
  }

  pairingInfo(timeoutMs = PAIRING_TIMEOUT_MS, signal?: AbortSignal): Promise<PairingInfo> {
    return this.request<PairingInfo>('/api/pairing/info', { timeoutMs, signal });
  }

  // --- §2.3 chunked uploads --------------------------------------------------
  initUpload(req: UploadInitRequest, signal?: AbortSignal): Promise<UploadInitResponse> {
    return this.request<UploadInitResponse>('/api/uploads/init', { method: 'POST', json: req, signal });
  }

  uploadStatus(uploadId: string, signal?: AbortSignal): Promise<UploadStatusResponse> {
    return this.request<UploadStatusResponse>(`/api/uploads/${encodeURIComponent(uploadId)}`, { signal });
  }

  /** A read-only check. Never use POST /complete to locate a legacy recording. */
  uploadReceipt(uploadId: string): Promise<UploadCompleteResponse> {
    return this.request<UploadCompleteResponse>(`/api/uploads/${encodeURIComponent(uploadId)}/receipt`, {
      timeoutMs: 120000,
    });
  }

  cancelUpload(uploadId: string): Promise<{upload_id: string; cancelled: boolean; cleaned: boolean}> {
    return this.request(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE', timeoutMs: 3000 });
  }

  /** Raw octet-stream PUT. RN's networking layer serialises Uint8Array bodies as binary. */
  uploadChunk(
    uploadId: string,
    index: number,
    bytes: Uint8Array,
    chunkSha256: string,
    signal?: AbortSignal,
  ): Promise<UploadChunkResponse> {
    return this.request<UploadChunkResponse>(`/api/uploads/${encodeURIComponent(uploadId)}/chunk/${index}`, {
      method: 'PUT',
      body: bytes as unknown as BodyInit,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-SHA256': chunkSha256 },
      timeoutMs: CHUNK_TIMEOUT_MS,
      signal,
    });
  }

  completeUpload(uploadId: string, sha256: string, signal?: AbortSignal): Promise<UploadCompleteResponse> {
    return this.request<UploadCompleteResponse>(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      json: { sha256 },
      timeoutMs: CHUNK_TIMEOUT_MS,
      signal,
    });
  }

  // --- §2.4 jobs ------------------------------------------------------------
  listJobs(params: { status?: JobState; limit?: number } = {}): Promise<JobListResponse> {
    const q: string[] = [];
    if (params.status) q.push(`status=${encodeURIComponent(params.status)}`);
    if (params.limit) q.push(`limit=${params.limit}`);
    return this.request<JobListResponse>(`/api/jobs${q.length ? `?${q.join('&')}` : ''}`, { timeoutMs: 5000 });
  }

  getJob(jobId: string): Promise<JobStatus> {
    return this.request<JobStatus>(`/api/jobs/${encodeURIComponent(jobId)}`);
  }

  cancelJob(jobId: string): Promise<JobCancelResponse> {
    return this.request<JobCancelResponse>(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
  }

  // --- §2.5 spaces ------------------------------------------------------------
  listSpaces(q?: string): Promise<SpaceListResponse> {
    return this.request<SpaceListResponse>(`/api/spaces${q ? `?q=${encodeURIComponent(q)}` : ''}`, { timeoutMs: 8000 }).then(list => ({
      ...list, spaces: list.spaces.map(space => ({ ...space, id: this.localId(space.id) })),
    }));
  }

  getSpace(id: string): Promise<SpaceDetail> {
    return this.request<SpaceDetail>(`/api/spaces/${encodeURIComponent(this.remoteId(id))}`).then(d => this.detail(d));
  }

  patchSpace(id: string, patch: SpacePatchRequest): Promise<SpaceDetail> {
    return this.request<SpaceDetail>(`/api/spaces/${encodeURIComponent(this.remoteId(id))}`, { method: 'PATCH', json: patch }).then(d => this.detail(d));
  }

  /** Verify published assets against the originating node before reclaiming storage. */
  cacheProof(id: string, original = false): Promise<{snapshot_id:string; model_sha256:string; audio:string|null;
    raw_sha256:string|null; capture_id:string|null; publication:string; space_id:string;
    engine?: EngineName | 'device'; partial?: boolean; completed_job_id?: string | null}> {
    const url = `/api/spaces/${encodeURIComponent(this.remoteId(id))}/cache-proof`;
    return this.request(url + (original ? '?include_original=true' : ''), {timeoutMs:120000});
  }

  retryCapture(captureId: string, req: ReconstructRequest): Promise<ReconstructResponse> {
    return this.request<ReconstructResponse>(`/api/captures/${encodeURIComponent(captureId)}/retry`, {
      method: 'POST', json: req, timeoutMs: 120000,
    });
  }

  deleteSpace(id: string, purgeOriginal = false): Promise<SpaceDeleteResponse> {
    const path = `/api/spaces/${encodeURIComponent(this.remoteId(id))}`;
    return this.request<SpaceDeleteResponse>(path + (purgeOriginal ? '?purge_original=true' : ''), { method: 'DELETE' });
  }

  patchPins(id: string, req: PinsPatchRequest): Promise<SpaceDetail> {
    return this.request<SpaceDetail>(`/api/spaces/${encodeURIComponent(this.remoteId(id))}/pins`, { method: 'PATCH', json: req }).then(d => this.detail(d));
  }

  uploadAttachment(id: string, fileUri: string, filename: string, mimeType: string): Promise<AttachmentUploadResponse> {
    const form = new FormData();
    // React Native FormData accepts { uri, name, type } file descriptors for local files.
    form.append('file', { uri: fileUri, name: filename, type: mimeType } as unknown as Blob);
    return this.request<AttachmentUploadResponse>(`/api/spaces/${encodeURIComponent(this.remoteId(id))}/attachments`, {
      method: 'POST',
      body: form,
      timeoutMs: 60000,
    });
  }

  reconstruct(id: string, req: ReconstructRequest = {}): Promise<ReconstructResponse> {
    return this.request<ReconstructResponse>(`/api/spaces/${encodeURIComponent(this.remoteId(id))}/reconstruct`, {
      method: 'POST',
      json: req,
    });
  }
}

export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError(0, 'ERR_LOCAL', e instanceof Error ? e.message : String(e));
}
