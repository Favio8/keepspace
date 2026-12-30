/**
 * Phone-local types (not part of the frozen cross-boundary contract).
 */
import type { CapturePreset, EngineName, Manifest, NodeEndpoint, SpaceLocation, SpaceSummary } from './contracts';

export interface NodeCredentials {
  nodeId?: string;
  legacy?: boolean;
  baseUrl: string;
  token: string;
  nodeName: string | null;
  endpoints?: NodeEndpoint[];
}

export type NodeConnection = 'unpaired' | 'checking' | 'online' | 'offline';

export type UploadTaskStatus =
  | 'local'
  | 'archived'
  | 'hashing'
  | 'pending'
  | 'uploading'
  | 'paused'
  | 'completing'
  | 'completed'
  | 'retained'
  | 'failed'
  | 'cancelled';

export interface UploadTask {
  nodeId: string | null;
  id: string;
  fileUri: string;
  filename: string;
  totalSize: number;
  chunkSize: number;
  sha256: string | null;
  title: string;
  capturedAt: string;
  location: SpaceLocation | null;
  extractAudio: boolean;
  preset: CapturePreset;
  /** Reconstruction engine override sent to /api/uploads/init; null = node default. */
  engine: EngineName | null;
  durationSec: number;
  uploadId: string | null;
  totalChunks: number;
  receivedChunks: number[];
  /** Bytes hashed so far while status === 'hashing' or checkpointed during streaming upload. */
  hashedBytes: number;
  /** Serialized intermediate SHA-256 state at a 64B-aligned chunk boundary (null if none). */
  sha256State: string | null;
  /** Number of contiguous prefix chunks [0..sha256Chunks-1] folded into `sha256State`. */
  sha256Chunks: number;
  status: UploadTaskStatus;
  jobId: string | null;
  /** Stable original receipt. Worker retries may issue a different job ID. */
  captureId?: string | null;
  spaceId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PendingSyncKind = 'pins' | 'camera' | 'meta';

export interface PendingSyncRow {
  spaceId: string;
  kind: PendingSyncKind;
  updatedAt: string;
  rev: number;
}

export interface PendingAttachmentRow {
  spaceId: string;
  localPath: string;
  createdAt: string;
}

/** One card on the Spaces gallery: a locally cached Vault entry and/or a remote summary. */
export interface GalleryItem {
  id: string;
  title: string;
  capturedAt: string;
  locationName: string | null;
  pinCount: number;
  /** Absolute file:// uri of local cover, or absolute http url of remote cover. */
  coverUri: string | null;
  cached: boolean;
  /** Remote splat size when it is too large for auto-download (shown as a tap-to-download badge). */
  remoteSplatBytes: number | null;
  updateAvailable?: boolean;
  rollback?: boolean;
  dirty: boolean;
  manifest: Manifest | null;
  remote: SpaceSummary | null;
}

export interface CachedSpaceInfo {
  id: string;
  title: string;
  sizeBytes: number;
  hasSplat: boolean;
}
