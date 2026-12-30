/**
 * HTTP API response/request types — mirror docs/CONTRACTS.md §2 (FROZEN v1.0).
 * Worker HTTP 接口类型，与 CONTRACTS.md 第 2 节保持一致。
 */
import type { CameraPose, MemoryPin } from "../bridge/protocol";

export type EngineName = "mock" | "brush" | "gsplat";
export type PresetName = "fast" | "balanced" | "high" | "custom";

export interface ApiErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

export interface HealthInfo {
  status: string;
  version: string;
  engine: EngineName;
  mock_mode: boolean;
  /** Engines this node can run right now (newer Workers; e.g. "gsplat" when a cloud GPU is up). */
  engines_available?: EngineName[];
}

export type EndpointKind = "usb" | "lan" | "tailscale" | "tunnel" | "custom";

export interface NodeEndpoint {
  kind: EndpointKind;
  url: string;
  label?: string;
}

export type TunnelState = "stopped" | "starting" | "running" | "error";
export type TunnelMode = "quick" | "named";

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

export interface RemoteSettingsPatch {
  keep_awake?: boolean;
  auto_start_tunnel?: boolean;
}

export interface PairingInfo {
  presets?: Record<string, Record<string, { target_frames: number; max_splats: number; iterations: number }>>;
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
  engine: EngineName;
  mock_mode: boolean;
  available_engines: EngineName[];
  gpu_info: string;
  cpu_percent: number;
  memory_percent: number;
  disk_free_bytes: number;
  disk_total_bytes: number;
  vault_path: string;
  version: string;
}

export interface Location {
  name: string | null;
  lat: number | null;
  lng: number | null;
}

export interface Reconstruction {
  partial?: boolean;
  /** `device` records the source of a phone export; it is never a Worker command. */
  engine: EngineName | "device";
  preset: PresetName;
  frames_used: number;
  splat_count: number;
  psnr: number | null;
  duration_sec: number;
  created_at: string;
}

export interface SpaceSummary {
  snapshot_id?: string;
  revision?: number;
  model_version?: string | null;
  coordinate_frame_id?: string | null;
  publication?: "preview" | "final";
  id: string;
  title: string;
  captured_at: string;
  location: Location | null;
  cover_url: string | null;
  splat_url: string;
  ambient_audio_url: string | null;
  pin_count: number;
  has_raw_video: boolean;
  reconstruction: Reconstruction;
}

export interface ModelVersion {
  version: string;
  active: boolean;
  publication: string;
  reconstruction: Reconstruction;
}

export interface SpaceDetail {
  snapshot_id?: string;
  applied_changes?: Record<string, {pin_id:string; outcome:string}>;
  unplaced_pins?: Record<string, string>;
  revision?: number;
  model_version?: string | null;
  coordinate_frame_id?: string | null;
  publication?: "preview" | "final";
  schema_version: "1.0";
  id: string;
  title: string;
  captured_at: string;
  location: Location | null;
  assets: { splat: string; ambient_audio: string | null; cover: string | null; raw_video: string | null };
  reconstruction: Reconstruction;
  initial_camera: CameraPose;
  pins: MemoryPin[];
  has_raw_video: boolean;
  urls: { splat: string; ambient_audio: string | null; cover: string | null; raw_video: string | null };
}

export type JobState =
  | "QUEUED" | "EXTRACTING" | "SFM" | "TRAINING" | "EXPORTING" | "COMPLETED" | "FAILED" | "CANCELLED";

export const ACTIVE_JOB_STATES: readonly JobState[] = ["QUEUED", "EXTRACTING", "SFM", "TRAINING", "EXPORTING"];

export interface JobStatus {
  job_id: string;
  space_id: string;
  title: string;
  engine: EngineName;
  preset: PresetName;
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

export interface UploadInitRequest {
  filename: string;
  total_size: number;
  chunk_size?: number;
  sha256?: string | null;
  title?: string;
  captured_at?: string;
  location?: Location | null;
  include_embedded_location?: boolean;
  extract_audio?: boolean;
  preset?: PresetName;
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

export interface UploadStatus {
  upload_id: string;
  status: string;
  filename: string;
  total_size: number;
  chunk_size: number;
  total_chunks: number;
  received_chunks: number[];
  received_bytes: number;
}

export interface UploadCompleteResponse {
  archived: boolean;
  upload_id: string;
  /** The stable capture identifier, even when recovery created another job. */
  job_id: string;
  active_job_id?: string | null;
  space_id: string;
  status: JobState | "RECOVERY_REQUIRED" | "UNAVAILABLE";
  sha256: string;
}

export interface AttachmentResponse {
  path: string;
  url: string;
  size: number;
  content_type: string;
}

export interface ReconstructRequest {
  engine?: EngineName;
  preset?: PresetName;
  target_frames?: number;
  max_splats?: number;
  iterations?: number;
}

export interface SpacePatch {
  base_revision?: number;
  title?: string;
  location?: Location | null;
  initial_camera?: CameraPose;
}
