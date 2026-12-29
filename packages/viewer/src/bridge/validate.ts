/**
 * Runtime validation for inbound host messages (trust boundary: anything can postMessage).
 * 入站消息运行时校验：宿主消息不可信，逐字段检查后才交给查看器。
 */
import {
  BRIDGE_PROTOCOL,
  HOST_TO_VIEWER_TYPES,
  type CameraPose,
  type HostToViewerMessage,
  type LoadSpacePayload,
  type MemoryPin,
  type SplatFormat,
  type Vec3,
  type ViewerMode,
} from "./protocol";

export type ParseResult =
  | { ok: true; message: HostToViewerMessage }
  /** `relevant=false` means the message is unrelated noise (devtools, extensions) and is ignored silently. */
  | { ok: false; relevant: boolean; reason: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";

export function isVec3(v: unknown): v is Vec3 {
  return Array.isArray(v) && v.length === 3 && v.every(isNum);
}

export function asCameraPose(v: unknown): CameraPose | null {
  if (!isObj(v)) return null;
  const { position, target, up, fov } = v;
  if (!isVec3(position) || !isVec3(target) || !isVec3(up) || !isNum(fov)) return null;
  return { position, target, up, fov: Math.min(120, Math.max(10, fov)) };
}

export function asPin(v: unknown): MemoryPin | null {
  if (!isObj(v)) return null;
  const { id, position, title, note, photos, created_at } = v;
  if (!isStr(id) || !isVec3(position) || !isStr(title)) return null;
  return {
    id,
    position,
    title,
    note: isStr(note) ? note : "",
    photos: Array.isArray(photos) ? photos.filter(isStr) : [],
    created_at: isStr(created_at) ? created_at : new Date().toISOString(),
  };
}

const FORMATS: readonly SplatFormat[] = ["ply", "spz", "splat"];
const MODES: readonly ViewerMode[] = ["orbit", "pin", "clean"];

function asLoadSpace(p: Obj): LoadSpacePayload | string {
  if (!isStr(p.spaceId) || p.spaceId.length === 0) return "spaceId must be a non-empty string";
  if (!isStr(p.splatUrl)) return "splatUrl must be a string";
  const hasB64 = isStr(p.splatBase64) && p.splatBase64.length > 0;
  if (p.splatUrl.length === 0 && !hasB64) return "splatUrl or splatBase64 is required";
  const camera = asCameraPose(p.initialCamera);
  if (!camera) return "initialCamera must be {position,target,up,fov}";
  if (!Array.isArray(p.pins)) return "pins must be an array";
  const pins = p.pins.map(asPin);
  if (pins.some((x) => x === null)) return "pins[] contains an invalid MemoryPin";
  const fmt = p.splatFormat;
  if (fmt !== undefined && !FORMATS.includes(fmt as SplatFormat)) return "splatFormat must be ply | spz | splat";
  const out: LoadSpacePayload = {
    requestId: isStr(p.requestId) ? p.requestId : undefined,
    coordinateFrame: isStr(p.coordinateFrame) ? p.coordinateFrame : undefined,
    spaceId: p.spaceId,
    splatUrl: p.splatUrl,
    initialCamera: camera,
    pins: pins as MemoryPin[],
    ambientAudioUrl: isStr(p.ambientAudioUrl) && p.ambientAudioUrl ? p.ambientAudioUrl : null,
    ambientAudioBase64: isStr(p.ambientAudioBase64) && p.ambientAudioBase64 ? p.ambientAudioBase64 : null,
    autoPlayAudio: p.autoPlayAudio === true,
  };
  if (hasB64) out.splatBase64 = p.splatBase64 as string;
  if (fmt !== undefined) out.splatFormat = fmt as SplatFormat;
  return out;
}

export function parseHostMessage(data: unknown): ParseResult {
  let raw: unknown = data;
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (!trimmed.startsWith("{")) return { ok: false, relevant: false, reason: "not JSON" };
    try {
      raw = JSON.parse(trimmed);
    } catch {
      const relevant = trimmed.includes(BRIDGE_PROTOCOL);
      return { ok: false, relevant, reason: "malformed JSON" };
    }
  }
  if (!isObj(raw)) return { ok: false, relevant: false, reason: "not an object" };

  const { protocol, type, payload } = raw;
  const knownType = isStr(type) && (HOST_TO_VIEWER_TYPES as readonly string[]).includes(type);
  if (protocol !== BRIDGE_PROTOCOL) {
    // Only complain when something clearly tried to speak our protocol.
    const relevant = protocol !== undefined && knownType;
    return { ok: false, relevant, reason: `unsupported protocol ${String(protocol)}` };
  }
  if (!knownType) return { ok: false, relevant: true, reason: `unknown message type ${String(type)}` };
  const p: Obj = isObj(payload) ? payload : {};
  const timestamp = isNum(raw.timestamp) ? raw.timestamp : Date.now();

  switch (type) {
    case "LOAD_SPACE": {
      const parsed = asLoadSpace(p);
      if (typeof parsed === "string") return { ok: false, relevant: true, reason: `LOAD_SPACE: ${parsed}` };
      return { ok: true, message: { protocol: BRIDGE_PROTOCOL, type, payload: parsed, timestamp } };
    }
    case "TOGGLE_AUDIO": {
      const payloadOut: { muted?: boolean; volume?: number } = {};
      if (typeof p.muted === "boolean") payloadOut.muted = p.muted;
      if (isNum(p.volume)) payloadOut.volume = Math.min(1, Math.max(0, p.volume));
      return { ok: true, message: { protocol: BRIDGE_PROTOCOL, type, payload: payloadOut, timestamp } };
    }
    case "SET_MODE": {
      if (!MODES.includes(p.mode as ViewerMode)) {
        return { ok: false, relevant: true, reason: "SET_MODE: mode must be orbit | pin | clean" };
      }
      const payloadOut = { mode: p.mode as ViewerMode, resetCamera: p.resetCamera === true };
      return { ok: true, message: { protocol: BRIDGE_PROTOCOL, type, payload: payloadOut, timestamp } };
    }
    case "CAMERA_SAVE_DEFAULT": {
      const payloadOut: { requestId?: string } = {};
      if (isStr(p.requestId)) payloadOut.requestId = p.requestId;
      return { ok: true, message: { protocol: BRIDGE_PROTOCOL, type, payload: payloadOut, timestamp } };
    }
    default:
      return { ok: false, relevant: true, reason: "unreachable" };
  }
}
