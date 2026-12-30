/**
 * LOCKED type definitions mirroring docs/CONTRACTS.md (FROZEN v1.0).
 * Do not rename fields. Any change must go through the coordinator first.
 */

// ---------------------------------------------------------------------------
// §1 Vault manifest.json
// ---------------------------------------------------------------------------

export type Vec3 = [number, number, number];

export interface SpaceLocation {
  name: string | null;
  lat: number | null;
  lng: number | null;
}

export interface ManifestAssets {
  splat: string;
  ambient_audio: string | null;
  cover: string | null;
  raw_video: string | null;
}

export type EngineName = 'mock' | 'brush' | 'gsplat';
export type ReconstructionPreset = 'fast' | 'balanced' | 'high' | 'custom';
export type CapturePreset = Exclude<ReconstructionPreset, 'custom'>;

export interface ReconstructionInfo {
  engine: EngineName | 'device';
  preset: ReconstructionPreset;
  partial?: boolean;
  registration_ratio?: number | null;
  frames_used: number;
  splat_count: number;
  psnr: number | null;
  duration_sec: number;
  created_at: string;
}

export interface CameraPose {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  fov: number;
}

export interface MemoryPin {
  id: string;
  position: Vec3;
  title: string;
  note: string;
  photos: string[];
  created_at: string;
}

export interface Manifest {
  /** References a phone take. Stripped from portable shares and never sent to a worker. */
  local_capture_id?: string;
  revision?: number;
  snapshot_id?: string;
  /** Local-only, kept outside the format's 100 active pins. */
  pending_pins?: MemoryPin[];
  cached_assets?: Partial<Record<'splat'|'cover'|'ambient_audio', string>>;
  mobile_copy?: {sha256:string; count:number};
  model_version?: string | null;
  coordinate_frame_id?: string | null;
  publication?: 'preview' | 'final';
  base_pins?: MemoryPin[];
  base_title?: string;
  base_camera?: CameraPose;
  model_sha256?: string | null;
  unplaced_pins?: Record<string, string>;
  schema_version: '1.0';
  id: string;
  title: string;
  captured_at: string;
  location: SpaceLocation | null;
  assets: ManifestAssets;
  reconstruction: ReconstructionInfo;
  initial_camera: CameraPose;
  pins: MemoryPin[];
}

export const MANIFEST_LIMITS = {
  titleMax: 60,
  locationNameMax: 120,
  pinsMax: 100,
  pinTitleMax: 100,
  pinNoteMax: 2000,
  pinPhotosMax: 5,
  fovMin: 20,
  fovMax: 120,
} as const;

// ---------------------------------------------------------------------------
// §2 HTTP API
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | 'ERR_UNAUTHORIZED'
  | 'ERR_FORBIDDEN'
  | 'ERR_RATE_LIMITED'
  | 'ERR_NOT_FOUND'
  | 'ERR_UPLOAD_EXPIRED'
  | 'ERR_SPACE_BUSY'
  | 'ERR_INSUFFICIENT_DISK'
  | 'ERR_VIDEO_TOO_LONG'
  | 'ERR_MISSING_CHUNKS'
  | 'ERR_CHECKSUM_MISMATCH'
  | 'ERR_NO_RAW_VIDEO'
  | 'ERR_PIN_LIMIT_EXCEEDED'
  | 'ERR_INVALID_PAYLOAD'
  | 'ERR_TOO_BLURRY'
  | 'ERR_SFM_LOW_REGISTRATION'
  | 'ERR_ENGINE_BINARY_MISSING'
  | 'ERR_RECONSTRUCTION_FAILED';

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode | string;
    message: string;
    details: Record<string, unknown>;
  };
}

export interface HealthResponse {
  node_id?: string;
  status: 'ok';
  version: string;
  engine: EngineName | string;
  mock_mode: boolean;
}

export type EndpointKind = 'usb' | 'lan' | 'tailscale' | 'tunnel' | 'custom';

export interface NodeEndpoint {
  kind: EndpointKind;
  url: string;
  label?: string;
}

export type TunnelState = 'stopped' | 'starting' | 'running' | 'error';
export type TunnelMode = 'quick' | 'named';

export interface RemoteAccessStatus {
  tailscale_ip: string | null;
  tailscale_url: string | null;
  tunnel_state: TunnelState;
  tunnel_mode: TunnelMode;
  tunnel_url: string | null;
  custom_url: string | null;
  cloudflared_available: boolean;
  keep_awake: boolean;
  vault_auth_enforced: boolean;
  last_error: string | null;
}

export interface PairingInfo {
  cloud_cleanup_pending?: boolean;
  node_id?: string;
  node_name: string;
  lan_ip: string;
  port: number;
  base_url: string;
  token: string;
  qr_payload: string;
  endpoints?: NodeEndpoint[];
  remote?: RemoteAccessStatus;
  engine: EngineName | string;
  mock_mode: boolean;
  available_engines: string[];
  gpu_info: string;
  cpu_percent: number;
  memory_percent: number;
  disk_free_bytes: number;
  disk_total_bytes: number;
  vault_path: string;
  version: string;
}

/** Decoded `qr_payload` JSON (v1 or v2 with multi-endpoint routes). */
export interface PairQrPayload {
  type: 'keepspace_pair';
  version: 1 | 2;
  url: string;
  token: string;
  node_name: string;
  endpoints?: Array<{ kind: EndpointKind; url: string }>;
}

export const UPLOAD_LIMITS = {
  defaultChunkSize: 5242880,
  minChunkSize: 1024,
  maxChunkSize: 20971520,
  maxTotalSize: 2147483648,
  maxDurationSec: 180,
  minRecommendedDurationSec: 10,
} as const;

export interface UploadInitRequest {
  include_embedded_location?: boolean;
  filename: string;
  total_size: number;
  chunk_size?: number;
  sha256?: string | null;
  title?: string;
  captured_at?: string;
  location?: SpaceLocation | null;
  extract_audio?: boolean;
  preset?: CapturePreset;
  engine?: EngineName | null;
  duration_sec?: number | null;
}

export interface UploadInitResponse {
  upload_id: string;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  expires_at: string;
  warnings: string[];
}

export interface UploadStatusResponse {
  upload_id: string;
  status: string;
  filename: string;
  total_size: number;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  received_bytes: number;
}

export interface UploadChunkResponse {
  upload_id: string;
  index: number;
  size: number;
  received_chunks: number[];
  total_chunks: number;
}

export interface UploadCompleteResponse {
  archived?: boolean;
  active_job_id?: string | null;
  upload_id: string;
  job_id: string;
  space_id: string;
  status: JobState | 'RECOVERY_REQUIRED' | 'UNAVAILABLE';
  sha256: string;
}

export type JobState =
  | 'QUEUED'
  | 'EXTRACTING'
  | 'SFM'
  | 'TRAINING'
  | 'EXPORTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export const ACTIVE_JOB_STATES: readonly JobState[] = ['QUEUED', 'EXTRACTING', 'SFM', 'TRAINING', 'EXPORTING'];

export interface JobStatus {
  job_id: string;
  space_id: string;
  title: string;
  engine: string;
  preset: string;
  status: JobState;
  stage_label: string;
  progress: number;
  stage_progress: number;
  eta_sec: number | null;
  error_code: string | null;
  error_message: string | null;
  log_tail: string[];
  created_at: string;
  updated_at: string;
}

export interface JobListResponse {
  jobs: JobStatus[];
}

export interface JobCancelResponse {
  job_id: string;
  status: 'CANCELLED';
  message: string;
}

export interface SpaceSummary {
  publication?: 'preview' | 'final';
  revision?: number;
  snapshot_id?: string;
  model_version?: string | null;
  id: string;
  title: string;
  captured_at: string;
  location: SpaceLocation | null;
  cover_url: string | null;
  splat_url: string;
  ambient_audio_url: string | null;
  pin_count: number;
  has_raw_video: boolean;
  reconstruction: ReconstructionInfo;
}

export interface SpaceListResponse {
  spaces: SpaceSummary[];
  total: number;
}

export interface SpaceUrls {
  splat: string;
  ambient_audio: string | null;
  cover: string | null;
  raw_video: string | null;
}

export interface SpaceDetail extends Manifest {
  applied_changes?: Record<string, PinReceipt>;
  raw_sha256?: string | null;
  capture_id?: string | null;
  completed_job_id?: string | null;
  has_raw_video: boolean;
  urls: SpaceUrls;
}

export interface SpacePatchRequest {
  base_revision?: number;
  title?: string;
  location?: SpaceLocation | null;
  initial_camera?: CameraPose;
}

export interface PinReceipt {
  pin_id: string;
  outcome: 'applied' | 'deleted' | 'conflict' | 'kept_remote';
}

export interface PinOperation {
  reposition?: boolean;
  id: string;
  operation_id: string;
  source_frame: string;
  before: MemoryPin | null;
  after: MemoryPin | null;
}

export interface PinsPatchRequest {
  base_revision: number;
  changes: PinOperation[];
}

export interface AttachmentUploadResponse {
  path: string;
  url: string;
  size: number;
  content_type: string;
}

export interface ReconstructRequest {
  engine?: EngineName;
  preset?: ReconstructionPreset;
  target_frames?: number;
  max_splats?: number;
  iterations?: number;
}

export interface ReconstructResponse {
  job_id: string;
  space_id: string;
  status: 'QUEUED';
}

/** `DELETE /api/spaces/{id}` (409 ERR_SPACE_BUSY while a reconstruction job targets it). */
export interface SpaceDeleteResponse {
  deleted: boolean;
  space_id: string;
}

// ---------------------------------------------------------------------------
// §3 WebView <-> Mobile bridge (keepspace-bridge/v1)
// ---------------------------------------------------------------------------

export type BridgeProtocolVersion = 'keepspace-bridge/v1';
export const BRIDGE_PROTOCOL: BridgeProtocolVersion = 'keepspace-bridge/v1';

export type ViewerMode = 'orbit' | 'pin' | 'clean';
export type SplatFormat = 'ply' | 'spz' | 'splat';

export interface LoadSpacePayload {
  requestId?: string;
  coordinateFrame?: string | null;
  spaceId: string;
  splatUrl: string;
  /** Optional base64-encoded splat binary for strict offline Android WebView environments */
  splatBase64?: string;
  splatFormat?: SplatFormat;
  ambientAudioUrl?: string | null;
  ambientAudioBase64?: string | null;
  initialCamera: CameraPose;
  pins: MemoryPin[];
  autoPlayAudio?: boolean;
}

export interface ToggleAudioPayload {
  muted?: boolean;
  volume?: number;
}

export interface SetModePayload {
  mode: ViewerMode;
  resetCamera?: boolean;
}

export interface CameraSaveDefaultRequestPayload {
  requestId?: string;
}

export interface ReadyPayload {
  version: string;
  embed: boolean;
  webgl2: boolean;
  formats: SplatFormat[];
}

export interface PinPlacedPayload {
  spaceId: string;
  position: Vec3;
  screenPoint: { x: number; y: number };
}

export interface PinSelectedPayload {
  spaceId: string;
  pinId: string;
  pin: MemoryPin;
}

export interface CameraSaveDefaultEventPayload {
  spaceId: string;
  camera: CameraPose;
  requestId?: string;
}

export type BridgeErrorCode =
  | 'ERR_NO_SURFACE_HIT'
  | 'ERR_LOAD_FAILED'
  | 'ERR_WEBGL_CONTEXT_LOST'
  | 'ERR_AUDIO_PLAYBACK'
  | 'ERR_INVALID_MESSAGE';

export interface ErrorPayload {
  requestId?: string;
  code: BridgeErrorCode;
  message: string;
  recoverable: boolean;
}

export type HostToViewerMessage =
  | { protocol: BridgeProtocolVersion; type: 'LOAD_SPACE'; payload: LoadSpacePayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: 'TOGGLE_AUDIO'; payload: ToggleAudioPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: 'SET_MODE'; payload: SetModePayload; timestamp: number }
  | {
      protocol: BridgeProtocolVersion;
      type: 'CAMERA_SAVE_DEFAULT';
      payload: CameraSaveDefaultRequestPayload;
      timestamp: number;
    };

export type ViewerToHostMessage =
  | { protocol: BridgeProtocolVersion; type: 'MODEL_LOADED'; payload: {spaceId:string;requestId:string}; timestamp:number }
  | { protocol: BridgeProtocolVersion; type: 'FIRST_FRAME'; payload: {spaceId:string;requestId:string}; timestamp:number }
  | { protocol: BridgeProtocolVersion; type: 'READY'; payload: ReadyPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: 'PIN_PLACED'; payload: PinPlacedPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: 'PIN_SELECTED'; payload: PinSelectedPayload; timestamp: number }
  | {
      protocol: BridgeProtocolVersion;
      type: 'CAMERA_SAVE_DEFAULT';
      payload: CameraSaveDefaultEventPayload;
      timestamp: number;
    }
  | { protocol: BridgeProtocolVersion; type: 'ERROR'; payload: ErrorPayload; timestamp: number };

export type BridgeMessage = HostToViewerMessage | ViewerToHostMessage;
