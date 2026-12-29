/**
 * keepspace-bridge/v1 — WebView <-> Mobile / parent-frame protocol.
 * Mirrors docs/CONTRACTS.md §3.2 exactly (FROZEN v1.0). Do not rename fields.
 * WebView 与宿主（手机 App / 父页面）之间的消息协议，字段与 CONTRACTS.md 完全一致。
 */
export type BridgeProtocolVersion = "keepspace-bridge/v1";
export const BRIDGE_PROTOCOL: BridgeProtocolVersion = "keepspace-bridge/v1";

export type Vec3 = [number, number, number];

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

export type ViewerMode = "orbit" | "pin" | "clean";
export type SplatFormat = "ply" | "spz" | "splat";

// --- Host (Mobile / Parent) -> Viewer ---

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
  /** Omit to toggle current mute state; pass explicit boolean to force */
  muted?: boolean;
  /** Target gain 0.0 - 1.0 (default 0.8) */
  volume?: number;
}

export interface SetModePayload {
  mode: ViewerMode;
  /** If true, smoothly fly camera back to initialCamera */
  resetCamera?: boolean;
}

export interface CameraSaveDefaultRequestPayload {
  requestId?: string;
}

// --- Viewer -> Host (Mobile / Parent) ---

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

export type ViewerErrorCode =
  | "ERR_NO_SURFACE_HIT"
  | "ERR_LOAD_FAILED"
  | "ERR_WEBGL_CONTEXT_LOST"
  | "ERR_AUDIO_PLAYBACK"
  | "ERR_INVALID_MESSAGE";

export interface ErrorPayload {
  requestId?: string;
  code: ViewerErrorCode;
  message: string;
  recoverable: boolean;
}

export type HostToViewerMessage =
  | { protocol: BridgeProtocolVersion; type: "LOAD_SPACE"; payload: LoadSpacePayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "TOGGLE_AUDIO"; payload: ToggleAudioPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "SET_MODE"; payload: SetModePayload; timestamp: number }
  | {
      protocol: BridgeProtocolVersion;
      type: "CAMERA_SAVE_DEFAULT";
      payload: CameraSaveDefaultRequestPayload;
      timestamp: number;
    };

export type ViewerToHostMessage =
  | { protocol: BridgeProtocolVersion; type: "MODEL_LOADED"; payload: {spaceId:string;requestId:string}; timestamp:number }
  | { protocol: BridgeProtocolVersion; type: "FIRST_FRAME"; payload: {spaceId:string;requestId:string}; timestamp:number }
  | { protocol: BridgeProtocolVersion; type: "READY"; payload: ReadyPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "PIN_PLACED"; payload: PinPlacedPayload; timestamp: number }
  | { protocol: BridgeProtocolVersion; type: "PIN_SELECTED"; payload: PinSelectedPayload; timestamp: number }
  | {
      protocol: BridgeProtocolVersion;
      type: "CAMERA_SAVE_DEFAULT";
      payload: CameraSaveDefaultEventPayload;
      timestamp: number;
    }
  | { protocol: BridgeProtocolVersion; type: "ERROR"; payload: ErrorPayload; timestamp: number };

export type ViewerToHostType = ViewerToHostMessage["type"];
export type ViewerToHostPayload<T extends ViewerToHostType> = Extract<ViewerToHostMessage, { type: T }>["payload"];

export const HOST_TO_VIEWER_TYPES = ["LOAD_SPACE", "TOGGLE_AUDIO", "SET_MODE", "CAMERA_SAVE_DEFAULT"] as const;
export const VIEWER_TO_HOST_TYPES = ["READY", "MODEL_LOADED", "FIRST_FRAME", "PIN_PLACED", "PIN_SELECTED", "CAMERA_SAVE_DEFAULT", "ERROR"] as const;
