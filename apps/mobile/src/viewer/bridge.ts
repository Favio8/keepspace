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
    Array.isArray(v.photos)
  );
}

function isPose(v: unknown): boolean {
  return isObj(v) && isVec3(v.position) && isVec3(v.target) && isVec3(v.up) && typeof v.fov === 'number';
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
  | { ks_host: 'load'; phase: 'start' | 'progress' | 'end'; loaded: number; total: number | null; ok: boolean };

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

/**
 * Host-only splat load observer, injected before the viewer boots. The frozen bridge has no
 * "splat loaded" event, so this watches the viewer's XHR for `*.ply|*.spz|*.splat` and reports
 * `{ks_host:'load', phase:'start'|'progress'|'end'}` (end fires after two painted frames, so the
 * native loading veil lifts only once geometry is on screen instead of on a bare READY).
 */
export const LOAD_HOOK_SCRIPT = `
(function () {
  if (window.__ksHostLoadHook) return; window.__ksHostLoadHook = true;
  var RE = /\\.(ply|spz|splat)(\\?|#|$)/i;
  function post(o) { try { if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(o)); } catch (e) {} }
  function postEnd(ok) {
    if (!ok) { post({ ks_host: 'load', phase: 'end', loaded: 0, total: null, ok: false }); return; }
    setTimeout(function () {
      var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
      raf(function () { raf(function () { post({ ks_host: 'load', phase: 'end', loaded: 0, total: null, ok: true }); }); });
    }, 0);
  }
  var X = window.XMLHttpRequest;
  if (X && X.prototype) {
    var open = X.prototype.open, send = X.prototype.send;
    X.prototype.open = function (m, u) { try { this.__ksSplat = RE.test(String(u)); } catch (e) {} return open.apply(this, arguments); };
    X.prototype.send = function () {
      if (this.__ksSplat) {
        var x = this, last = 0;
        post({ ks_host: 'load', phase: 'start', loaded: 0, total: null, ok: true });
        x.addEventListener('progress', function (e) {
          var now = Date.now(); if (now - last < 150) return; last = now;
          post({ ks_host: 'load', phase: 'progress', loaded: e.loaded, total: e.lengthComputable ? e.total : null, ok: true });
        });
        x.addEventListener('loadend', function () {
          var ok = (x.status === 0 || (x.status >= 200 && x.status < 300)) && !!x.response;
          postEnd(ok);
        });
      }
      return send.apply(this, arguments);
    };
  }
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      var url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
      if (!RE.test(url)) return origFetch.apply(this, arguments);
      post({ ks_host: 'load', phase: 'start', loaded: 0, total: null, ok: true });
      var finished = false;
      function finish(ok) { if (finished) return; finished = true; postEnd(ok); }
      return origFetch.apply(this, arguments).then(function (res) {
        if (!res || !res.ok) { finish(false); return res; }
        try {
          if (res.body && typeof res.body.getReader === 'function' && typeof ReadableStream === 'function' && typeof Response === 'function') {
            var reader = res.body.getReader();
            var cl = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : 0;
            var total = Number.isFinite(cl) && cl > 0 ? cl : null;
            var loaded = 0, last = 0;
            var stream = new ReadableStream({
              pull: function (ctrl) {
                return reader.read().then(function (chunk) {
                  if (chunk.done) { ctrl.close(); finish(true); return; }
                  if (chunk.value) {
                    loaded += chunk.value.byteLength || chunk.value.length || 0;
                    var now = Date.now();
                    if (now - last >= 150) {
                      last = now;
                      post({ ks_host: 'load', phase: 'progress', loaded: loaded, total: total, ok: true });
                    }
                    ctrl.enqueue(chunk.value);
                  }
                }, function (err) { ctrl.error(err); finish(false); throw err; });
              },
              cancel: function (reason) { finish(false); return reader.cancel(reason); }
            });
            var wrapped = new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
            try { Object.defineProperty(wrapped, 'url', { value: res.url }); } catch (e) {}
            return wrapped;
          }
        } catch (e) {}
        finish(true);
        return res;
      }, function (err) { finish(false); throw err; });
    };
  }
})();
true;
`;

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
