/**
 * keepspace-bridge/v1 helpers (docs/CONTRACTS.md §3).
 * Host -> Viewer messages are serialised here; Viewer -> Host messages are validated before
 * they reach screen logic, so a malformed message can never crash the review screen.
 */
import {
  BRIDGE_PROTOCOL,
  type HostToViewerMessage,
  type MemoryPin,
  type ViewerToHostMessage,
} from '../types/contracts';

type HostType = HostToViewerMessage['type'];
type HostPayload<T extends HostType> = Extract<HostToViewerMessage, { type: T }>['payload'];

export function hostMessage<T extends HostType>(type: T, payload: HostPayload<T>): string {
  return JSON.stringify({ protocol: BRIDGE_PROTOCOL, type, payload, timestamp: Date.now() });
}

/** One request owns both the file:// attempt and the streamed fallback. */
export function viewerRequest(id = '', url = '') {
  return { id, url, modelLoaded: false, ready: false, metadataPending: false };
}

type ViewerRequest = ReturnType<typeof viewerRequest>;
type ModelEvent = Extract<ViewerToHostMessage, { type: 'MODEL_LOADED' | 'FIRST_FRAME' }>;

/** Retain only the newest metadata while a model is loading. Sending another
 * LOAD_SPACE in that interval can interrupt an older WebView's stream. */
export function planViewerLoad(request: ViewerRequest, url: string, inline: boolean): 'start' | 'defer' | 'refresh' {
  if (!request.id || request.url !== url || inline) return 'start';
  if (request.ready) return 'refresh';
  request.metadataPending = true;
  return 'defer';
}

export function acceptModelEvent(
  request: ViewerRequest,
  spaceId: string,
  msg: ModelEvent,
): 'ignore' | 'loaded' | 'ready' | 'refresh' {
  if (request.ready || !request.id || msg.payload.spaceId !== spaceId || msg.payload.requestId !== request.id)
    return 'ignore';
  if (msg.type === 'MODEL_LOADED') {
    if (request.modelLoaded) return 'ignore';
    request.modelLoaded = true;
    return 'loaded';
  }
  if (!request.modelLoaded) return 'ignore';
  request.ready = true;
  const action = request.metadataPending ? 'refresh' : 'ready';
  request.metadataPending = false;
  return action;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isVec3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isPin(v: unknown): v is MemoryPin {
  return (
    isObj(v) &&
    typeof v.id === 'string' &&
    isVec3(v.position) &&
    typeof v.title === 'string' &&
    typeof v.note === 'string' &&
    Array.isArray(v.photos) &&
    v.photos.every((photo) => typeof photo === 'string')
  );
}

function isPose(v: unknown): boolean {
  return isObj(v) && isVec3(v.position) && isVec3(v.target) && isVec3(v.up) && Number.isFinite(v.fov);
}

export function parseViewerMessage(raw: string): ViewerToHostMessage | null {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(msg) || msg.protocol !== BRIDGE_PROTOCOL || !isObj(msg.payload)) return null;
  const p = msg.payload;
  switch (msg.type) {
    case 'MODEL_LOADED':
    case 'FIRST_FRAME':
      return typeof p.spaceId === 'string' && typeof p.requestId === 'string' ? msg as unknown as ViewerToHostMessage : null;
    case 'READY':
      return typeof p.version === 'string' ? (msg as unknown as ViewerToHostMessage) : null;
    case 'PIN_PLACED':
      return typeof p.spaceId === 'string' && isVec3(p.position) ? (msg as unknown as ViewerToHostMessage) : null;
    case 'PIN_SELECTED':
      return typeof p.spaceId === 'string' && isPin(p.pin) ? (msg as unknown as ViewerToHostMessage) : null;
    case 'CAMERA_SAVE_DEFAULT':
      return typeof p.spaceId === 'string' && isPose(p.camera) ? (msg as unknown as ViewerToHostMessage) : null;
    case 'ERROR':
      return typeof p.code === 'string' && typeof p.message === 'string'
        ? (msg as unknown as ViewerToHostMessage)
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Host-only control channel (not part of keepspace-bridge/v1)
// ---------------------------------------------------------------------------

/**
 * Messages posted by scripts the host injects itself (`{"ks_host": ...}`), kept apart from the
 * frozen bridge protocol: host tap detection and the chunked offline splat stream handshake.
 */
export type HostControl =
  | { ks_host: 'tap' }
  | { ks_host: 'stream_probe'; token: string; ok: boolean }
  | { ks_host: 'stream_ack'; token: string; seq: number }
  | { ks_host: 'stream_error'; token: string; message: string }
  | { ks_host: 'sway'; ok: boolean; on: boolean }
  | { ks_host: 'load'; requestId?:string; phase: 'start' | 'progress' | 'end'; loaded: number; total: number | null; ok: boolean };

export function parseHostControl(raw: string): HostControl | null {
  if (raw.length > 8192 || !raw.startsWith('{"ks_host"')) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  switch (v.ks_host) {
    case 'tap':
      return { ks_host: 'tap' };
    case 'stream_probe':
      return typeof v.token === 'string' ? { ks_host: 'stream_probe', token: v.token, ok: v.ok === true } : null;
    case 'stream_ack':
      return typeof v.token === 'string' && typeof v.seq === 'number'
        ? { ks_host: 'stream_ack', token: v.token, seq: v.seq }
        : null;
    case 'stream_error':
      return typeof v.token === 'string'
        ? { ks_host: 'stream_error', token: v.token, message: typeof v.message === 'string' ? v.message : 'stream failed' }
        : null;
    case 'sway':
      return { ks_host: 'sway', ok: v.ok === true, on: v.on === true };
    case 'load': {
      const phase =
        v.phase === 'start' || v.phase === 'progress' || v.phase === 'end'
          ? v.phase
          : typeof v.done === 'boolean'
            ? v.done
              ? 'end'
              : 'progress'
            : null;
      if (!phase) return null;
      return {
        ks_host: 'load',
        requestId: typeof v.requestId === 'string' ? v.requestId : undefined,
        phase,
        loaded: typeof v.loaded === 'number' && Number.isFinite(v.loaded) ? v.loaded : 0,
        total: typeof v.total === 'number' && Number.isFinite(v.total) && v.total > 0 ? v.total : null,
        ok: v.ok !== false,
      };
    }
    default:
      return null;
  }
}

const POST_FN =
  'function(o){if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(JSON.stringify(o));}';

/** Asks the viewer whether it exposes the chunked stream API (`__ksStreamStart/Chunk/Finish`). */
export function streamProbeScript(token: string): string {
  const t = JSON.stringify(token);
  return `(function(){var post=${POST_FN};var ok=typeof window.__ksStreamStart==='function'&&typeof window.__ksStreamChunk==='function'&&typeof window.__ksStreamFinish==='function';post({ks_host:'stream_probe',token:${t},ok:ok});})();true;`;
}

/**
 * Runs one stream step (`expr`, e.g. `window.__ksStreamChunk("...")`) and acks it with `seq`, so
 * the host sends the next ~1 MiB slice only after the WebView has consumed this one. Promise-
 * returning steps (such as `__ksStreamFinish`) are awaited before the ack, and `false` / `-1`
 * results or rejected Promises are reported as `stream_error`.
 */
export function streamStepScript(token: string, seq: number, expr: string): string {
  const t = JSON.stringify(token);
  return `(function(){var post=${POST_FN};function fail(e){post({ks_host:'stream_error',token:${t},message:String((e&&e.message)||e)});}function done(v){if(v===false||v===-1){fail('stream step returned '+String(v));return;}post({ks_host:'stream_ack',token:${t},seq:${seq}});}try{var r=${expr};if(r&&typeof r.then==='function'){r.then(done,fail);}else{done(r);}}catch(e){fail(e);}})();true;`;
}

/**
 * Volumetric sway (空间微动展示): runs `window.__ksSetSway(on)` when the viewer bundle exposes it
 * and reports `{ks_host:'sway', ok, on}`. An older viewer without the hook answers ok:false and
 * nothing else happens, so the toggle degrades to a no-op instead of throwing.
 */
export function swayScript(on: boolean): string {
  const v = on ? 'true' : 'false';
  return `(function(){var post=${POST_FN};var ok=false;var actual=${v};try{if(typeof window.__ksSetSway==='function'){actual=Boolean(window.__ksSetSway(${v}));ok=true;}}catch(e){ok=false;}post({ks_host:'sway',ok:ok,on:actual});})();true;`;
}
