/**
 * Screen 3 · 3D 沉浸回顾页 (Space Viewer).
 * Full-bleed #0B0B0C WebView loading the offline viewer from a file:// origin, driven over
 * keepspace-bridge/v1 (READY -> LOAD_SPACE, TOGGLE_AUDIO, SET_MODE, CAMERA_SAVE_DEFAULT;
 * PIN_PLACED, PIN_SELECTED, CAMERA_SAVE_DEFAULT, ERROR). Ambient audio plays natively via
 * expo-av with a 300 ms gain ramp. Everything reads from the phone Vault, so it works offline.
 * The HUD shows title, date and place only (no engine / PSNR jargon) plus a host-only "空间微动展示" (sway) toggle
 * that calls `window.__ksSetSway` when the viewer bundle has it (no-op otherwise).
 */
import { Ionicons } from '@expo/vector-icons';
import { Audio } from 'expo-av';
import { BlurView } from 'expo-blur';
import * as FileSystem from 'expo-file-system';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  Alert,
  BackHandler,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { PinBottomSheet, type PinEditStatus, type PinSheetState } from '../components/PinBottomSheet';
import { showToast } from '../components/Toast';
import { getClient, isOnline } from '../services/nodeService';
import { repositionPin, saveDefaultCamera } from '../services/pinService';
import { bumpVault, downloadSpace, syncStore } from '../services/syncService';
import { useStore } from '../state/store';
import { fileSize, localAsset, localAudioUri, readManifest, spaceFileUri } from '../storage/localVault';
import { colors, mono, radius, spacing, TOUCH_MIN } from '../theme/tokens';
import type { Manifest, MemoryPin, SplatFormat, ViewerMode, ViewerToHostMessage } from '../types/contracts';
import { formatBytes, formatDate } from '../utils/format';
import { randomId } from '../utils/ids';
import {
  acceptModelEvent,
  hostMessage,
  parseHostControl,
  parseViewerMessage,
  planViewerLoad,
  streamProbeScript,
  streamStepScript,
  swayScript,
  viewerRequest,
  type HostControl,
} from '../viewer/bridge';
import { ensureOfflineViewer } from '../viewer/offlineViewerHtml';

export interface SpaceViewerScreenProps {
  spaceId: string;
  onClose: () => void;
}

/**
 * Offline fallback when the WebView cannot XHR the file:// splat (ERR_LOAD_FAILED):
 * stream it into the viewer via `window.__ksStream{Start,Chunk,Finish}` in ~1 MiB slices instead
 * of one giant base64 postMessage (a 48 MB splat used to peak at >400 MB and OOM the renderer).
 * The slice is a multiple of 3 bytes so every slice is standalone base64 without mid-stream `=`.
 */
const STREAM_SLICE_BYTES = 3 * 349525; // 1,048,575 B
const STREAM_MAX_BYTES = 32 * 1024 * 1024;
/** Only tiny splats may use the legacy single-message `splatBase64` path (viewer without stream API). */
const SINGLE_MESSAGE_MAX_BYTES = 2 * 1024 * 1024;
const STREAM_STEP_TIMEOUT_MS = 15000;
const STREAM_PROBE_TIMEOUT_MS = 2000;
/** onRenderProcessGone / WebGL context loss: auto-remount at most this many times. */
const MAX_AUTO_REMOUNTS = 2;
/** Single taps toggle the HUD only after this window, so a double-tap-to-fly never flickers it. */
const TAP_DEBOUNCE_MS = 260;
/** READY normally arrives on its own; this is the late-bridge safety net after onLoadEnd. */
const LOAD_FALLBACK_MS = 1200;
const AUDIO_GAIN = 0.8;
const RAMP_MS = 300;
/** Network completion is not a rendered frame. A timeout offers a retry. */
const LOAD_IDLE_MS = 30000;
/** Never keep the loading veil longer than this without any progress signal. */
const LOAD_STALL_MS = 30000;
const KEEP_AWAKE_TAG = 'keepspace-viewer';
const DISPOSE_WEBVIEW_SCRIPT = 'try{window.__ksDispose&&window.__ksDispose();}catch(e){}true;';

/** Only FIRST_FRAME with the active request ID releases the native veil. */
type LoadState =
  | { phase: 'boot' | 'fetch' | 'stream'; pct: number | null }
  | { phase: 'done' }
  | { phase: 'tooLarge'; bytes: number };

type FallbackResult = 'streamed' | 'single' | 'tooLarge' | 'unavailable';

/**
 * Host-side tap detector (not part of the bridge contract): posts `{ks_host:'tap'}` for a short,
 * single-finger, non-moving tap. Deferred with setTimeout so the viewer's own PIN_SELECTED /
 * PIN_PLACED / ERROR for the same tap always arrives first.
 */
const TAP_SCRIPT = `
(function () {
  if (window.__ksHostTap) return; window.__ksHostTap = true;
  var s = null, multi = false, active = 0;
  document.addEventListener('pointerdown', function (e) {
    active++;
    if (e.target && e.target.closest && e.target.closest('.ks-pin')) { s = null; multi = true; return; }
    if (active === 1) { s = { x: e.clientX, y: e.clientY, t: Date.now() }; multi = false; } else { multi = true; }
  }, true);
  document.addEventListener('pointermove', function (e) {
    if (s && Math.abs(e.clientX - s.x) + Math.abs(e.clientY - s.y) > 10) s = null;
  }, true);
  function up(e) {
    active = Math.max(0, active - 1);
    if (e.type === 'pointerup' && s && !multi && active === 0 && Date.now() - s.t < 350 && window.ReactNativeWebView) {
      setTimeout(function () { window.ReactNativeWebView.postMessage('{"ks_host":"tap"}'); }, 0);
    }
    if (active === 0) s = null;
  }
  document.addEventListener('pointerup', up, true);
  document.addEventListener('pointercancel', up, true);
})();
true;
`;

function splatFormatOf(rel: string): SplatFormat {
  if (/\.spz$/i.test(rel)) return 'spz';
  if (/\.splat$/i.test(rel)) return 'splat';
  return 'ply';
}

type HudMode = ViewerMode;

/** iOS uses native BlurView; Android avoids 7 overlapping BlurView surfaces over the WebGL SurfaceView. */
function HudBackdrop({ intensity }: { intensity: number }): JSX.Element | null {
  return Platform.OS === 'ios' ? <BlurView intensity={intensity} tint="dark" style={StyleSheet.absoluteFill} /> : null;
}

function GlassButton({
  icon,
  label,
  onPress,
  active,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  onPress: () => void;
  active?: boolean;
}): JSX.Element {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.glassBtn, active && styles.glassBtnActive, pressed && { opacity: 0.7 }]}
    >
      <HudBackdrop intensity={30} />
      <Ionicons name={icon} size={19} color={active ? colors.amber : colors.onDark} />
    </Pressable>
  );
}

export function SpaceViewerScreen({ spaceId, onClose }: SpaceViewerScreenProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const webRef = useRef<WebView>(null);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [viewerUri, setViewerUri] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [webKey, setWebKey] = useState(0);
  const [mode, setMode] = useState<HudMode>('orbit');
  const [hudVisible, setHudVisible] = useState(true);
  const [sheet, setSheet] = useState<PinSheetState | null>(null);
  const [movingPin, setMovingPin] = useState<MemoryPin | null>(null);
  const moveRequest = useRef<{ pin: MemoryPin; frame: string; requestId: string } | null>(null);
  const [hasAudio, setHasAudio] = useState(false);
  const [muted, setMuted] = useState(false);
  const [viewerReady, setViewerReady] = useState(false);
  const [crashed, setCrashed] = useState(false);
  const [load, setLoad] = useState<LoadState>({ phase: 'boot', pct: null });
  const [veilMounted, setVeilMounted] = useState(true);
  /** Volumetric sway showcase (viewer-side gentle camera drift); off on tap, Pin mode and remount. */
  const [sway, setSway] = useState(false);
  const swayRef = useRef(false);
  const swayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swayUnsupportedShown = useRef(false);
  const swayHintShown = useRef(false);
  const { width: winW } = useWindowDimensions();
  const veil = useRef(new Animated.Value(1)).current;
  const loadIdleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadStallTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const manifestRef = useRef<Manifest | null>(null);
  const vaultVersion = useStore(syncStore, (s) => s.vaultVersion);
  const lastVaultVersion = useRef(vaultVersion);
  const readyRef = useRef(false);
  const base64Tried = useRef(false);
  const lastViewerEventAt = useRef(0);
  const [loadError,setLoadError] = useState<string | null>(null);
  const loadRequest = useRef(viewerRequest());
  const fallbackRequest = useRef<string | null>(null);
  const cameraRequest = useRef<string | null>(null);
  const soundRef = useRef<Audio.Sound | null>(null);
  const rampToken = useRef(0);
  const mutedRef = useRef(false);
  const hud = useRef(new Animated.Value(1)).current;
  /** Bumped on every WebView (re)mount; async work started for an older mount is discarded. */
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  const remounts = useRef(0);
  const loadFallbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadFallbackSentGen = useRef(-1);
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waiters = useRef(
    new Map<string, { resolve: (c: HostControl) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>(),
  );
  // Latest mode / sheet for timer callbacks (avoids stale closures in the tap debounce).
  const modeRef = useRef<HudMode>(mode);
  modeRef.current = mode;
  const sheetRef = useRef<PinSheetState | null>(sheet);
  sheetRef.current = sheet;
  const editStatus = useRef<PinEditStatus>('clean');
  const changeSheet = useCallback((next: PinSheetState | null) => {
    const current = sheetRef.current;
    const accept = () => {
      if (sheetRef.current === current) setSheet(next);
    };
    if (current?.kind === 'create' || current?.kind === 'edit') {
      if (editStatus.current === 'saving') return;
      if (editStatus.current === 'dirty') {
        Alert.alert('放弃这次编辑？', '尚未保存的文字和照片选择会丢失。', [
          { text: '继续编辑', style: 'cancel' },
          { text: '放弃修改', style: 'destructive', onPress: accept },
        ]);
        return;
      }
    }
    accept();
  }, []);

  const rejectWaiters = useCallback((reason: string, tokenPrefix?: string) => {
    for (const [key, w] of waiters.current) {
      if (tokenPrefix && !key.startsWith(`${tokenPrefix}:`)) continue;
      clearTimeout(w.timer);
      waiters.current.delete(key);
      w.reject(new Error(reason));
    }
  }, []);

  const disposeWebView = useCallback(() => {
    const w = webRef.current;
    if (!w) return;
    try {
      w.injectJavaScript(DISPOSE_WEBVIEW_SCRIPT);
      w.stopLoading();
    } catch {
      // WebView already detached
    }
  }, []);

  const handleClose = useCallback(() => {
    readyRef.current = false;
    loadRequest.current = viewerRequest();
    rampToken.current++;
    void soundRef.current?.pauseAsync().catch(() => undefined);
    rejectWaiters('unmounted');
    disposeWebView();
    onClose();
  }, [disposeWebView, onClose, rejectWaiters]);

  useEffect(() => {
    mountedRef.current = true;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
    return () => {
      mountedRef.current = false;
      disposeWebView();
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
      if (tapTimer.current) clearTimeout(tapTimer.current);
      if (swayTimer.current) clearTimeout(swayTimer.current);
      if (loadFallbackTimer.current) clearTimeout(loadFallbackTimer.current);
      if (loadIdleTimer.current) clearTimeout(loadIdleTimer.current);
      if (loadStallTimer.current) clearTimeout(loadStallTimer.current);
      rejectWaiters('unmounted');
    };
  }, [disposeWebView, rejectWaiters]);

  // ---- loading veil ----------------------------------------------------------------------
  const clearLoadTimers = useCallback(() => {
    if (loadIdleTimer.current) clearTimeout(loadIdleTimer.current);
    if (loadStallTimer.current) clearTimeout(loadStallTimer.current);
    loadIdleTimer.current = null;
    loadStallTimer.current = null;
  }, []);

  const failLoading = useCallback((message: string) => {
    clearLoadTimers();
    if (!mountedRef.current) return;
    readyRef.current = false;
    loadRequest.current = viewerRequest();
    rejectWaiters('crashed');
    rampToken.current++;
    setLoadError(message);
    setCrashed(true);
  },[clearLoadTimers, rejectWaiters]);

  const finishLoading = useCallback(() => {
    clearLoadTimers();
    setLoad({ phase: 'done' });
  }, [clearLoadTimers]);

  /** Any progress signal: show it and re-arm the stall guard. */
  const reportLoad = useCallback(
    (phase: 'fetch' | 'stream', pct: number | null) => {
      if (loadIdleTimer.current) clearTimeout(loadIdleTimer.current);
      loadIdleTimer.current = null;
      if (loadStallTimer.current) clearTimeout(loadStallTimer.current);
      loadStallTimer.current = setTimeout(()=>failLoading('模型加载超时，请检查缓存或重试'), LOAD_STALL_MS);
      setLoad({ phase, pct: pct === null ? null : Math.max(0, Math.min(1, pct)) });
    },
    [failLoading],
  );

  /** LOAD_SPACE was just sent for a fresh mount: wait for the XHR hook, but not forever. */
  const armLoadWatch = useCallback(() => {
    clearLoadTimers();
    setLoad({phase:'fetch',pct:null});
    loadIdleTimer.current = setTimeout(()=>failLoading("未收到首帧，请重试"), LOAD_IDLE_MS);
  }, [clearLoadTimers, failLoading]);

  // ---- load manifest + viewer file -------------------------------------------------------
  useEffect(() => {
    let alive = true;
    (async () => {
      const [m, uri] = await Promise.all([readManifest(spaceId), ensureOfflineViewer()]);
      if (!alive) return;
      if (!m) {
        setFatal('手机上暂时找不到这个空间，请返回相册检查本地内容。');
        return;
      }
      manifestRef.current = m;
      setManifest(m);
      setViewerUri(uri);
    })().catch((e: unknown) => {
      if (alive) setFatal(e instanceof Error ? e.message : String(e));
    });
    return () => {
      alive = false;
    };
  }, [spaceId]);

  // ---- bridge: host -> viewer -----------------------------------------------------------
  const post = useCallback((raw: string) => {
    webRef.current?.postMessage(raw);
  }, []);

  /** Host-only sway toggle (not a bridge message): a no-op on viewers without `__ksSetSway`. */
  const applySway = useCallback((next: boolean) => {
    if (swayTimer.current) {
      clearTimeout(swayTimer.current);
      swayTimer.current = null;
    }
    if (swayRef.current === next) return;
    swayRef.current = next;
    setSway(next);
    webRef.current?.injectJavaScript(swayScript(next));
  }, []);

  const splatUrlFor = useCallback((m: Manifest): string => {
    const key = [m.model_version ?? m.reconstruction.created_at, m.coordinate_frame_id ?? 'legacy',
      m.mobile_copy?.sha256 ?? m.model_sha256 ?? ''].join('|');
    return spaceFileUri(m.id, localAsset(m, 'splat')) + '?v=' + encodeURIComponent(key);
  }, []);

  const sendLoad = useCallback(
    (m: Manifest, splatBase64?: string, force = false) => {
      if (!mountedRef.current) return;
      const url = splatUrlFor(m);
      const action = planViewerLoad(loadRequest.current, url, force || !!splatBase64);
      if (action === 'defer') return;
      if (action === 'start') {
        rejectWaiters('aborted');
        fallbackRequest.current = null;
        base64Tried.current = !!splatBase64;
        loadRequest.current = viewerRequest(randomId('load', 24), url);
        cameraRequest.current = null;
        if (moveRequest.current) {
          moveRequest.current = null;
          setMovingPin(null);
          modeRef.current = 'orbit';
          setMode('orbit');
          post(hostMessage('SET_MODE', { mode: 'orbit' }));
          showToast('模型已更新，请重新选择锚点位置');
        }
        armLoadWatch();
      }
      post(
        hostMessage('LOAD_SPACE', {
          spaceId: m.id,
          splatUrl: url, requestId:loadRequest.current.id, coordinateFrame:m.coordinate_frame_id,
          ...(splatBase64 ? { splatBase64 } : {}),
          splatFormat: splatFormatOf(m.assets.splat),
          // Ambient audio is played natively (expo-av) so it survives WebView autoplay policies.
          ambientAudioUrl: null,
          initialCamera: m.initial_camera,
          pins: m.pins.filter(pin => !m.unplaced_pins?.[pin.id]),
          autoPlayAudio: false,
        }),
      );
    },
    [post, splatUrlFor, armLoadWatch, rejectWaiters],
  );

  // Hot-reload manifest when background sync updates local files (e.g. att_LOCAL -> att_SERVER
  // rename or merged desktop pins), keeping 3D geometry intact via in-place LOAD_SPACE refresh.
  useEffect(() => {
    if (vaultVersion === lastVaultVersion.current) return;
    lastVaultVersion.current = vaultVersion;
    let alive = true;
    readManifest(spaceId)
      .then((m) => {
        if (!alive || !m) return;
        const prev = manifestRef.current;
        if (prev && JSON.stringify(prev) === JSON.stringify(m)) return;
        manifestRef.current = m;
        setManifest(m);
        if (readyRef.current) sendLoad(m);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [spaceId, vaultVersion, sendLoad]);

  const setViewerMode = useCallback(
    (next: HudMode, resetCamera = false) => {
      if (next === 'clean' && modeRef.current !== 'clean') {
        showToast('轻点屏幕退出纯净模式', { durationMs: 1800 });
      }
      if (next === 'pin') applySway(false);
      else if (moveRequest.current) {
        moveRequest.current = null;
        setMovingPin(null);
      }
      modeRef.current = next;
      setMode(next);
      post(hostMessage('SET_MODE', { mode: next, resetCamera }));
      if (next === 'clean') setHudVisible(false);
      else setHudVisible(true);
    },
    [applySway, post],
  );

  // ---- native ambient audio --------------------------------------------------------------
  const ramp = useCallback(async (to: number) => {
    const sound = soundRef.current;
    if (!sound) return;
    const audible = () => mountedRef.current && loadRequest.current.ready && AppState.currentState === 'active';
    if (to > 0 && !audible()) return;
    const token = ++rampToken.current;
    try {
      const st = await sound.getStatusAsync();
      if (!st.isLoaded || token !== rampToken.current || soundRef.current !== sound) return;
      if (to > 0 && !audible()) return;
      const from = st.volume;
      if (to > 0 && !st.isPlaying) await sound.playAsync();
      const steps = 12;
      for (let i = 1; i <= steps; i += 1) {
        if (token !== rampToken.current || soundRef.current !== sound || (to > 0 && !audible())) return;
        await sound.setVolumeAsync(from + ((to - from) * i) / steps);
        await new Promise((r) => setTimeout(r, RAMP_MS / steps));
      }
      if (to === 0 && token === rampToken.current) await sound.pauseAsync();
    } catch {
      // Audio is ambience only; never surface playback hiccups.
    }
  }, []);

  const audioReady = load.phase === 'done' && !crashed && !fatal;
  useEffect(() => {
    setHasAudio(false);
    if (!manifest || !audioReady || !loadRequest.current.ready) return;
    let disposed = false;
    (async () => {
      const uri = await localAudioUri(manifest);
      if (!uri || disposed) return;
      await Audio.setAudioModeAsync({
        playsInSilentModeIOS: true,
        staysActiveInBackground: false,
        shouldDuckAndroid: true,
      });
      if (disposed || !loadRequest.current.ready) return;
      const { sound } = await Audio.Sound.createAsync({ uri }, { isLooping: true, volume: 0, shouldPlay: false });
      if (disposed || !loadRequest.current.ready) {
        await sound.unloadAsync();
        return;
      }
      soundRef.current = sound;
      setHasAudio(true);
      if (!mutedRef.current && AppState.currentState === 'active') void ramp(AUDIO_GAIN);
    })().catch(() => { if (!disposed) setHasAudio(false); });
    return () => {
      disposed = true;
      rampToken.current += 1;
      const s = soundRef.current;
      soundRef.current = null;
      if (s) void s.unloadAsync().catch(() => undefined);
    };
    // The soundtrack belongs to the visible scene, including after a WebView crash.
  }, [audioReady, manifest?.id, manifest?.assets.ambient_audio, manifest?.cached_assets?.ambient_audio, ramp]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      const sound = soundRef.current;
      if (!sound) return;
      if (s === 'active') {
        if (!mutedRef.current) void ramp(AUDIO_GAIN);
      } else {
        rampToken.current += 1;
        void sound.pauseAsync().catch(() => undefined);
      }
    });
    return () => sub.remove();
  }, [ramp]);

  const toggleAudio = (): void => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    post(hostMessage('TOGGLE_AUDIO', { muted: next, volume: AUDIO_GAIN }));
    void ramp(next ? 0 : AUDIO_GAIN);
  };

  // ---- HUD visibility ---------------------------------------------------------------------
  useEffect(() => {
    Animated.timing(hud, { toValue: hudVisible ? 1 : 0, duration: 220, useNativeDriver: true }).start();
  }, [hud, hudVisible]);

  // Loading veil: fades out (200 ms) once the splat is on screen, fades back in on remount.
  const loading = load.phase === 'boot' || load.phase === 'fetch' || load.phase === 'stream';
  useEffect(() => {
    if (loading) {
      setVeilMounted(true);
      Animated.timing(veil, { toValue: 1, duration: 120, useNativeDriver: true }).start();
      return;
    }
    Animated.timing(veil, { toValue: 0, duration: 200, useNativeDriver: true }).start(({ finished }) => {
      if (finished) setVeilMounted(false);
    });
  }, [loading, veil]);

  // ---- bridge: viewer -> host -----------------------------------------------------------
  const waitControl = useCallback((key: string, timeoutMs: number): Promise<HostControl> => {
    return new Promise<HostControl>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.current.delete(key);
        reject(new Error('WebView 未响应'));
      }, timeoutMs);
      waiters.current.set(key, { resolve, reject, timer });
    });
  }, []);

  const onControl = useCallback(
    (c: HostControl) => {
      if (c.ks_host === 'tap') return;
      if (c.ks_host === 'sway') {
        if (c.ok) {
          swayRef.current = c.on;
          setSway(c.on);
          if (c.on && !swayHintShown.current) {
            swayHintShown.current = true;
            showToast('空间微动展示', { detail: '轻点画面即可接管视角', durationMs: 1600 });
          }
        } else if (c.on) {
          // Older viewer bundle without the hook: revert quietly, explain once per screen.
          swayRef.current = false;
          setSway(false);
          if (!swayUnsupportedShown.current) {
            swayUnsupportedShown.current = true;
            showToast('当前 3D 查看器暂不支持空间微动', { detail: '更新应用后即可使用', durationMs: 2200 });
          }
        }
        return;
      }
      if (c.ks_host === 'load') {
        if (c.requestId === loadRequest.current.id && c.phase !== 'end' && !loadRequest.current.ready)
          reportLoad('fetch', c.total ? c.loaded / c.total : null);
        return;
      }
      if (c.ks_host === 'stream_error') {
        rejectWaiters(c.message, c.token);
        return;
      }
      const key = c.ks_host === 'stream_probe' ? `${c.token}:probe` : `${c.token}:${c.seq}`;
      const w = waiters.current.get(key);
      if (!w) return;
      clearTimeout(w.timer);
      waiters.current.delete(key);
      w.resolve(c);
    },
    [rejectWaiters, reportLoad],
  );

  const loadMessage = useCallback(
    (m: Manifest): string =>
      hostMessage('LOAD_SPACE', {
        spaceId: m.id,
        splatUrl: splatUrlFor(m), requestId:loadRequest.current.id, coordinateFrame:m.coordinate_frame_id,
        splatFormat: splatFormatOf(m.assets.splat),
        ambientAudioUrl: null,
        initialCamera: m.initial_camera,
        pins: m.pins.filter(pin => !m.unplaced_pins?.[pin.id]),
        autoPlayAudio: false,
      }),
    [splatUrlFor],
  );

  /**
   * Streams the local splat into the viewer: __ksStreamStart(totalSize) -> __ksStreamChunk(b64)
   * per ~1 MiB slice (each acked before the next is sent) -> __ksStreamFinish(LOAD_SPACE message).
   * The next slice is read from disk while the WebView decodes the current one (read-ahead), so
   * at most two slices of base64 are alive on the RN side. The finish message carries the file://
   * splatUrl, so later LOAD_SPACE pin refreshes stay in-place.
   */
  const streamSplat = useCallback(
    async (m: Manifest, uri: string, size: number, gen: number): Promise<void> => {
      const token = randomId('stm');
      const request = loadRequest.current.id;
      const total = Math.max(1, Math.ceil(size / STREAM_SLICE_BYTES));
      const active = () => mountedRef.current && genRef.current === gen && request === loadRequest.current.id;
      const step = async (seq: number, expr: string, timeoutMs = STREAM_STEP_TIMEOUT_MS): Promise<void> => {
        if (!active()) throw new Error('aborted');
        const ack = waitControl(`${token}:${seq}`, timeoutMs);
        webRef.current?.injectJavaScript(streamStepScript(token, seq, expr));
        await ack;
        if (!active()) throw new Error('aborted');
      };
      const read = (pos: number): Promise<string> => {
        const p = FileSystem.readAsStringAsync(uri, {
          encoding: FileSystem.EncodingType.Base64,
          position: pos,
          length: Math.min(STREAM_SLICE_BYTES, size - pos),
        });
        // Mark handled: an abort mid-stream may leave the read-ahead promise un-awaited.
        p.catch(() => undefined);
        return p;
      };
      reportLoad('stream', 0);
      const owner = JSON.stringify(request);
      await step(0, `window.__ksStreamStart(${size}, ${owner})`);
      let next: Promise<string> | null = size > 0 ? read(0) : null;
      let seq = 1;
      for (let pos = 0; pos < size && next; pos += STREAM_SLICE_BYTES) {
        const slice: string = await next;
        if (!active()) throw new Error('aborted');
        const nextPos = pos + STREAM_SLICE_BYTES;
        next = nextPos < size ? read(nextPos) : null;
        // Base64 alphabet is strictly [A-Za-z0-9+/=]; skip JSON.stringify overhead on the fast path.
        const chunkArg = /['\\\r\n]/.test(slice) ? JSON.stringify(slice) : `'${slice}'`;
        await step(seq, `window.__ksStreamChunk(${chunkArg}, ${owner})`);
        reportLoad('stream', seq / total);
        seq += 1;
      }
      // Decoding + GPU upload of the assembled splat happens here; allow it more time.
      await step(seq, `window.__ksStreamFinish(${loadMessage(manifestRef.current ?? m)})`, LOAD_STALL_MS);

    },
    [loadMessage, reportLoad, waitControl],
  );

  const tryBase64Fallback = useCallback(async (): Promise<FallbackResult> => {
    const m = manifestRef.current;
    if (!m || base64Tried.current) return 'unavailable';
    base64Tried.current = true;
    const gen = genRef.current;
    const request = loadRequest.current.id;
    const uri = spaceFileUri(m.id, localAsset(m,'splat'));
    const size = await fileSize(uri);
    if (!mountedRef.current || genRef.current !== gen || request !== loadRequest.current.id) throw new Error('aborted');
    if (size <= 0) return 'unavailable';
    if (size > STREAM_MAX_BYTES) return 'tooLarge';

    const probeToken = randomId('stm');
    const probe = waitControl(`${probeToken}:probe`, STREAM_PROBE_TIMEOUT_MS);
    webRef.current?.injectJavaScript(streamProbeScript(probeToken));
    const canStream = await probe.then(
      (c) => c.ks_host === 'stream_probe' && c.ok,
      () => false,
    );
    if (genRef.current !== gen || request !== loadRequest.current.id) throw new Error('aborted');
    if (canStream) {
      await streamSplat(m, uri, size, gen);
      return 'streamed';
    }
    // Viewer without the stream API: the single-message path is only safe for tiny files.
    if (size > SINGLE_MESSAGE_MAX_BYTES) return 'tooLarge';
    const b64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
    if (!mountedRef.current || genRef.current !== gen || request !== loadRequest.current.id) throw new Error('aborted');
    sendLoad(manifestRef.current ?? m, b64);
    return 'single';
  }, [sendLoad, streamSplat, waitControl]);

  /** A legacy full-size cache may exceed the current renderer's input budget. */
  const loadFromNode = useCallback(() => {
    const m = manifestRef.current;
    const client = getClient();
    if (!m || !client?.owns(m.id) || !isOnline()) {
      showToast('请连接原电脑节点后重试');
      return;
    }
    Alert.alert('下载手机副本？','将用原节点上的当前版本替换手机缓存。如果还有未同步的编辑，会先保留本机版本。',[
      {text:'取消',style:'cancel'},
      {text:'下载',onPress:()=>{
        const gen = genRef.current;
        setLoad({phase:'fetch',pct:null});
        void downloadSpace(client,m.id,{force:true,splat:'always',compact:true}).then(next=>{
          if (!mountedRef.current || gen !== genRef.current) return;
          manifestRef.current=next;
          setManifest(next);
          sendLoad(next, undefined, true);
          bumpVault();
        }).catch(e=>{
          if (mountedRef.current && gen === genRef.current) failLoading(e instanceof Error ? e.message : '下载失败');
        });
      }}
    ]);
  }, [failLoading,sendLoad]);

  /** Fresh WebView: resets the handshake, the fallback guard and any in-flight stream. */
  const remount = useCallback(() => {
    disposeWebView();
    genRef.current += 1;
    loadRequest.current = viewerRequest();
    fallbackRequest.current = null;
    cameraRequest.current = null;
    moveRequest.current = null;
    setMovingPin(null);
    modeRef.current = 'orbit';
    setMode('orbit');
    setHudVisible(true);
    setLoadError(null);
    readyRef.current = false;
    base64Tried.current = false;
    if (loadFallbackTimer.current) clearTimeout(loadFallbackTimer.current);
    loadFallbackTimer.current = null;
    if (swayTimer.current) clearTimeout(swayTimer.current);
    swayTimer.current = null;
    rejectWaiters('remount');
    clearLoadTimers();
    swayRef.current = false;
    setSway(false);
    setLoad({ phase: 'boot', pct: null });
    setViewerReady(false);
    setWebKey(genRef.current);
  }, [clearLoadTimers, disposeWebView, rejectWaiters]);

  /** Auto-recovers from renderer crashes / context loss, but never loops forever. */
  const autoRemount = useCallback((): boolean => {
    if (remounts.current >= MAX_AUTO_REMOUNTS) {
      genRef.current += 1;
      setViewerReady(false);
      failLoading('渲染已连续中断，请重试或打开更小的模型。');
      return false;
    }
    remounts.current += 1;
    remount();
    return true;
  }, [failLoading, remount]);

  const retryAfterCrash = useCallback(() => {
    remounts.current = 0;
    setCrashed(false);
    remount();
  }, [remount]);

  const startReposition = useCallback((pin: MemoryPin) => {
    const current = manifestRef.current;
    const request = loadRequest.current;
    if (!current || !request.ready || request.url !== splatUrlFor(current)) {
      showToast('请等画面加载完成再定位');
      return;
    }
    moveRequest.current = { pin, frame: current.coordinate_frame_id ?? 'legacy', requestId: request.id };
    setMovingPin(pin);
    setSheet(null);
    setViewerMode('pin');
  }, [setViewerMode, splatUrlFor]);

  const fallback = useCallback(async (m: Manifest | null, message: string) => {
    const request = loadRequest.current;
    if (!request.id || fallbackRequest.current === request.id || request.ready) return;
    fallbackRequest.current = request.id;
    const live = () => mountedRef.current && request === loadRequest.current && !request.ready;
    try {
      const result = await tryBase64Fallback();
      if (!live() || result === 'streamed' || result === 'single') return;
      if (result === 'tooLarge') {
        const bytes = m ? await fileSize(spaceFileUri(m.id, localAsset(m, 'splat'))) : 0;
        if (!live()) return;
        clearLoadTimers();
        setLoad({ phase: 'tooLarge', bytes });
        return;
      }
      console.warn('[viewer] load failed', message);
      failLoading('无法显示这个模型。请重试或从相册恢复另一份副本。');
    } catch (error) {
      if (!live()) return;
      failLoading('无法读取本机模型。请重试或检查相册中的原片。');
      console.warn('[viewer] load fallback failed', error instanceof Error ? error.message : message);
    } finally {
      if (fallbackRequest.current === request.id) fallbackRequest.current = null;
    }
  }, [clearLoadTimers, failLoading, tryBase64Fallback]);

  const handleViewer = useCallback(
    (msg: ViewerToHostMessage) => {
      const m = manifestRef.current;
      if (msg.type !== 'READY') lastViewerEventAt.current = Date.now();
      switch (msg.type) {
        case 'READY': {
          if (msg.payload.webgl2 === false) {
            failLoading('当前系统的网页组件不支持 WebGL2。请更新系统网页组件后再打开空间。');
            return;
          }
          const late = !readyRef.current && loadFallbackSentGen.current === genRef.current;
          readyRef.current = true;
          if (loadFallbackTimer.current) clearTimeout(loadFallbackTimer.current);
          loadFallbackTimer.current = null;
          setViewerReady(true);
          if (m) {
            // A load sent before the bridge attached may never have reached it.
            sendLoad(m, undefined, late && !loadRequest.current.modelLoaded && !base64Tried.current);
          }
          break;
        }
        case 'MODEL_LOADED':
        case 'FIRST_FRAME': {
          if (!m) return;
          const stage = acceptModelEvent(loadRequest.current, m.id, msg);
          if (stage === 'ignore') return;
          if (stage === 'loaded') {
            readyRef.current = true;
            setViewerReady(true);
            reportLoad('fetch', 1);
            return;
          }
          finishLoading();
          if (stage === 'refresh') sendLoad(m);
          break;
        }
        case 'PIN_PLACED': {
          if (!loadRequest.current.ready || modeRef.current !== 'pin' || sheetRef.current) return;
          if (!m || msg.payload.spaceId !== m.id) return;
          setHudVisible(true);
          const move = moveRequest.current;
          if (move) {
            // Consume the placement synchronously before accepting another tap.
            setViewerMode('orbit');
            if (move.requestId !== loadRequest.current.id || move.frame !== (m.coordinate_frame_id ?? 'legacy')) {
              showToast('空间已变化，请重新选择位置');
              return;
            }
            void repositionPin(m.id, move.pin.id, msg.payload.position, move.frame, move.pin)
              .then((next) => {
                if (!mountedRef.current || move.requestId !== loadRequest.current.id) return;
                manifestRef.current = next;
                setManifest(next);
                sendLoad(next);
                showToast('锚点已重新定位', { tone: 'success' });
              })
              .catch((error: unknown) => {
                if (mountedRef.current) showToast('定位未保存', { tone: 'warn', detail: error instanceof Error ? error.message : String(error) });
              });
            return;
          }
          setSheet({ kind: 'create', position: msg.payload.position, frame:m.coordinate_frame_id ?? 'legacy' });
          break;
        }
        case 'PIN_SELECTED':
          if (!loadRequest.current.ready) return;
          if (!m || msg.payload.spaceId !== m.id) return;
          if (moveRequest.current || sheetRef.current?.kind === 'edit' || sheetRef.current?.kind === 'create') return;
          if (!m.pins.some((pin) => pin.id === msg.payload.pinId)) return;
          setHudVisible(true);
          setSheet({ kind: 'view', pinId: msg.payload.pinId });
          break;
        case 'CAMERA_SAVE_DEFAULT': {
          if (!m || msg.payload.spaceId !== m.id) return;
          if (!loadRequest.current.ready || !cameraRequest.current || msg.payload.requestId !== cameraRequest.current) return;
          cameraRequest.current = null;
          const owner = loadRequest.current;
          saveDefaultCamera(m.id, msg.payload.camera, m.coordinate_frame_id ?? 'legacy')
            .then((next) => {
              if (!mountedRef.current || owner !== loadRequest.current) return;
              manifestRef.current = next;
              setManifest(next);
              sendLoad(next);
              showToast('已保存为默认视角', {
                tone: 'success',
                detail: '已保存在手机',
              });
            })
            .catch((e: unknown) => showToast('保存视角失败', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) }));
          break;
        }
        case 'ERROR': {
          const { code, message } = msg.payload;
          if (msg.payload.requestId && msg.payload.requestId !== loadRequest.current.id) return;
          if (code === 'ERR_NO_SURFACE_HIT') {
            showToast('请点击实体物体表面放置记忆');
          } else if (code === 'ERR_LOAD_FAILED') {
            if (msg.payload.recoverable === false) {
              failLoading('当前设备无法显示此模型，请更新系统网页组件后重试。');
              return;
            }
            void fallback(m, message);
          } else if (code === 'ERR_WEBGL_CONTEXT_LOST') {
            if (autoRemount()) showToast('3D 画面已重新载入', { detail: '画面已自动恢复' });
          }
          // ERR_AUDIO_PLAYBACK / ERR_INVALID_MESSAGE: recoverable, nothing for the user to do.
          break;
        }
        default:
          break;
      }
    },
    [autoRemount, fallback, finishLoading, failLoading, reportLoad, sendLoad, setViewerMode],
  );

  const onHostTap = useCallback(() => {
    // Any tap on the canvas hands the camera back to the user.
    const stoppedSway = swayRef.current;
    applySway(false);
    // A pin sheet is open: a tap on the 3D backdrop closes it right away (no 260 ms debounce),
    // unless the same tap selected / placed a pin (that viewer event arrives first).
    if (sheetRef.current) {
      if (tapTimer.current) clearTimeout(tapTimer.current);
      tapTimer.current = null;
      if (sheetRef.current.kind === 'edit' || sheetRef.current.kind === 'create') return;
      if (Date.now() - lastViewerEventAt.current < 450) return;
      setSheet(null);
      return;
    }
    // The tap that stopped the sway showcase should not also hide the HUD.
    if (stoppedSway) return;
    // Second tap inside the window = double tap (viewer flies to the point): leave the HUD alone.
    if (tapTimer.current) {
      clearTimeout(tapTimer.current);
      tapTimer.current = null;
      return;
    }
    tapTimer.current = setTimeout(() => {
      tapTimer.current = null;
      // The same tap already produced a viewer event (pin hit / placement / miss): don't toggle.
      if (Date.now() - lastViewerEventAt.current < 450) return;
      if (sheetRef.current) {
        if (sheetRef.current.kind === 'view' || sheetRef.current.kind === 'list') setSheet(null);
        return;
      }
      if (modeRef.current === 'pin') return;
      if (modeRef.current === 'clean') {
        setViewerMode('orbit');
        return;
      }
      setHudVisible((v) => !v);
    }, TAP_DEBOUNCE_MS);
  }, [applySway, setViewerMode]);

  const onMessage = useCallback(
    (e: WebViewMessageEvent) => {
      if (!mountedRef.current || genRef.current !== webKey || crashed) return;
      const raw = e.nativeEvent.data;
      const control = parseHostControl(raw);
      if (control) {
        if (control.ks_host === 'tap') onHostTap();
        else onControl(control);
        return;
      }
      const msg = parseViewerMessage(raw);
      if (msg) handleViewer(msg);
    },
    [handleViewer, onControl, onHostTap, webKey, crashed],
  );

  // READY normally arrives on its own; if the bridge attached late, push LOAD_SPACE once — but
  // never after READY already fired, and never twice for the same WebView mount.
  const onLoadEnd = useCallback(() => {
    if (genRef.current !== webKey || crashed) return;
    const gen = genRef.current;
    if (loadFallbackTimer.current) clearTimeout(loadFallbackTimer.current);
    loadFallbackTimer.current = setTimeout(() => {
      loadFallbackTimer.current = null;
      const m = manifestRef.current;
      if (!m || readyRef.current || genRef.current !== gen || loadFallbackSentGen.current === gen) return;
      loadFallbackSentGen.current = gen;
      sendLoad(m);
    }, LOAD_FALLBACK_MS);
  }, [crashed, sendLoad, webKey]);

  // ---- back handling -----------------------------------------------------------------------
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sheet) {
        changeSheet(null);
        return true;
      }
      if (mode === 'clean' || mode === 'pin') {
        setViewerMode('orbit');
        return true;
      }
      handleClose();
      return true;
    });
    return () => sub.remove();
  }, [changeSheet, handleClose, mode, setViewerMode, sheet]);

  // ---- render -------------------------------------------------------------------------------
  if (fatal) {
    return (
      <View style={[styles.root, styles.center, { paddingTop: insets.top }]}>
        <Ionicons name="cube-outline" size={36} color={colors.onDarkMuted} />
        <Text style={styles.fatal}>{fatal}</Text>
        <Pressable onPress={handleClose} style={styles.fatalBtn} accessibilityRole="button">
          <Text style={styles.fatalBtnText}>返回相册</Text>
        </Pressable>
      </View>
    );
  }

  const localOnly = spaceId.startsWith('local~');
  const placeTag = manifest?.location?.name ?? null;
  const modelLabel = manifest?.reconstruction.engine === 'mock' ? '演示' :
    manifest?.publication === 'preview' ? '预览' : manifest?.reconstruction.partial ? '局部重建' : null;
  /** 360–412 dp phones: the title pill shrinks instead of capping at the tablet width. */
  const narrow = winW < 420;
  const showPlace = !!placeTag;
  const CAPSULE: Array<{ key: 'orbit' | 'pin' | 'list' | 'clean'; label: string; icon: keyof typeof Ionicons.glyphMap }> = [
    { key: 'orbit', label: '漫游', icon: 'planet-outline' },
    { key: 'pin', label: '钉记忆', icon: 'location-outline' },
    { key: 'list', label: '锚点列表', icon: 'list-outline' },
    { key: 'clean', label: '纯净模式', icon: 'eye-off-outline' },
  ];

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      {viewerUri && !crashed ? (
        <WebView
          key={webKey}
          ref={webRef}
          source={{ uri: viewerUri }}
          style={styles.web}
          containerStyle={styles.web}
          originWhitelist={['*']}
          javaScriptEnabled
          domStorageEnabled
          allowFileAccess
          allowFileAccessFromFileURLs
          allowUniversalAccessFromFileURLs
          allowingReadAccessToURL={FileSystem.documentDirectory ?? undefined}
          mixedContentMode="always"
          mediaPlaybackRequiresUserAction={false}
          allowsInlineMediaPlayback
          setSupportMultipleWindows={false}
          overScrollMode="never"
          androidLayerType="hardware"
          injectedJavaScript={TAP_SCRIPT}
          onMessage={onMessage}
          onLoadEnd={onLoadEnd}
          onRenderProcessGone={() => {
            if (webKey === genRef.current) autoRemount();
          }}
          onContentProcessDidTerminate={() => {
            if (webKey === genRef.current) autoRemount();
          }}
          onError={() => {
            if (webKey === genRef.current) failLoading('无法打开本地查看器，请重试。');
          }}
        />
      ) : null}

      {crashed ? (
        <View style={[StyleSheet.absoluteFill, styles.center, styles.crash]}>
          <View style={styles.crashIcon}>
            <Ionicons name="cube-outline" size={30} color={colors.amber} />
          </View>
          <Text style={styles.crashTitle}>3D 场景暂时无法显示</Text>
          <Text style={styles.fatal}>
            {loadError ?? '请重试或从相册恢复另一份副本。'}
          </Text>
          <Pressable onPress={retryAfterCrash} style={styles.fatalBtn} accessibilityRole="button">
            <Text style={styles.fatalBtnText}>重新加载 3D 场景</Text>
          </Pressable>
          <Pressable onPress={handleClose} style={styles.crashGhost} accessibilityRole="button">
            <Text style={styles.crashGhostText}>返回相册</Text>
          </Pressable>
        </View>
      ) : null}

      {load.phase === 'tooLarge' && !crashed ? (
        <View style={[StyleSheet.absoluteFill, styles.center, styles.crash]}>
          <View style={styles.crashIcon}>
            <Ionicons name="cloud-download-outline" size={30} color={colors.amber} />
          </View>
          <Text style={styles.crashTitle}>模型太大，无法离线回放</Text>
          <Text style={styles.fatal}>
            这个模型有 {formatBytes(load.bytes)}，当前查看器无法完整载入。
            {localOnly ? '请返回相册查看原片或更换较小的模型。' : '可以从原节点下载手机副本，原模型会保留。'}
          </Text>
          {!localOnly ? <Pressable
            onPress={loadFromNode}
            style={({ pressed }) => [styles.fatalBtn, pressed && styles.pressed]}
            accessibilityRole="button"
          >
            <Text style={styles.fatalBtnText}>下载手机副本</Text>
          </Pressable> : null}
          <Pressable onPress={handleClose} style={styles.crashGhost} accessibilityRole="button">
            <Text style={styles.crashGhostText}>返回相册</Text>
          </Pressable>
        </View>
      ) : null}

      {veilMounted && !crashed && load.phase !== 'tooLarge' ? (
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center, styles.veil, { opacity: veil }]}>
          <ActivityIndicator color={colors.amber} />
          <Text style={styles.veilTitle}>
            {!viewerReady ? '正在打开空间…' : load.phase === 'stream' ? '正在从手机载入空间…' : '正在载入空间…'}
          </Text>
          {load.phase !== 'done' && load.pct !== null ? (
            <>
              <View style={styles.veilTrack}>
                <View style={[styles.veilFill, { width: `${Math.max(2, Math.round(load.pct * 100))}%` }]} />
              </View>
              <Text style={styles.veilPct}>{Math.round(load.pct * 100)}%</Text>
            </>
          ) : null}
          {manifest ? (
            <Text style={styles.veilSub} numberOfLines={1}>
              {manifest.title}
            </Text>
          ) : null}
        </Animated.View>
      ) : null}

      {/* Floating frosted HUD */}
      <Animated.View
        pointerEvents={hudVisible && mode !== 'clean' ? 'box-none' : 'none'}
        style={[StyleSheet.absoluteFill, { opacity: hud, display: crashed || load.phase === 'tooLarge' ? 'none' : 'flex' }]}
      >
        <View
          style={[
            styles.topRow,
            {
              paddingTop: insets.top + spacing.sm,
              paddingLeft: insets.left + spacing.lg,
              paddingRight: insets.right + spacing.lg,
            },
          ]}
        >
          <View style={styles.titleGroup}>
            <GlassButton icon="chevron-back" label="返回" onPress={sheet ? () => changeSheet(null) : handleClose} />
            <View style={[styles.titlePill, !narrow && styles.titlePillWide]}>
              <HudBackdrop intensity={30} />
              <Text style={styles.title} numberOfLines={1}>
                {modelLabel ? `${modelLabel} · ` : ''}{manifest?.title ?? ''}
              </Text>
              <View style={styles.subRow}>
                <Text style={styles.date}>{manifest ? formatDate(manifest.captured_at) : ''}</Text>
                {showPlace ? (
                  <Text style={styles.place} numberOfLines={1}>
                    · {placeTag}
                  </Text>
                ) : null}
              </View>
            </View>
          </View>
          <View style={styles.rightCol}>
            {viewerReady && !loading ? (
              <GlassButton
                icon="sparkles-outline"
                label={sway ? '关闭空间微动展示' : '空间微动展示'}
                active={sway}
                onPress={() => {
                  const next = !swayRef.current;
                  if (next && mode === 'pin') {
                    setViewerMode('orbit');
                    const gen = genRef.current;
                    if (swayTimer.current) clearTimeout(swayTimer.current);
                    swayTimer.current = setTimeout(() => {
                      swayTimer.current = null;
                      if (!mountedRef.current || genRef.current !== gen || modeRef.current === 'pin') return;
                      applySway(true);
                    }, 40);
                    return;
                  }
                  applySway(next);
                }}
              />
            ) : null}
            {hasAudio ? (
              <GlassButton
                icon={muted ? 'volume-mute-outline' : 'volume-high-outline'}
                label={muted ? '打开环境音' : '静音环境音'}
                active={!muted}
                onPress={toggleAudio}
              />
            ) : null}
            <GlassButton
              icon="refresh-outline"
              label="复位视角"
              onPress={() => {
                setViewerMode(mode === 'clean' ? 'orbit' : mode, true);
                showToast('视角已复位', { detail: '回到这个空间的默认视角', durationMs: 1400 });
              }}
            />
            <GlassButton
              icon="bookmark-outline"
              label="保存为默认视角"
              onPress={() => {
                if (!loadRequest.current.ready) return;
                const requestId = randomId('cam');
                cameraRequest.current = requestId;
                post(hostMessage('CAMERA_SAVE_DEFAULT', { requestId }));
              }}
            />
          </View>
        </View>

        {mode === 'pin' && !sheet && !loading ? (
          <View pointerEvents="none" style={[styles.pinHint, { bottom: Math.max(insets.bottom, spacing.sm) + 92 }]}>
            <Ionicons name="finger-print-outline" size={14} color={colors.amber} />
            <Text style={styles.pinHintText} numberOfLines={1}>
              {movingPin ? `轻点新位置，移动「${movingPin.title}」` : '点击物体表面，放置一枚记忆'}
            </Text>
          </View>
        ) : null}

        {!sheet && !loading ? (
          <View style={[styles.capsuleWrap, { bottom: Math.max(insets.bottom, spacing.sm) + spacing.lg }]}>
            <View style={styles.capsule}>
              <HudBackdrop intensity={36} />
              {movingPin ? (
                <Pressable accessibilityRole="button" accessibilityLabel="取消重新定位"
                  onPress={() => {
                    setViewerMode('orbit');
                    setSheet({ kind: 'view', pinId: movingPin.id });
                  }}
                  style={styles.cancelMove}>
                  <Ionicons name="close" size={17} color={colors.onDark} />
                  <Text style={styles.pinHintText}>取消定位</Text>
                </Pressable>
              ) : CAPSULE.map((c) => {
                const on = c.key === 'list' ? false : c.key === mode;
                return (
                  <Pressable
                    key={c.key}
                    onPress={() => {
                      if (c.key === 'list') setSheet({ kind: 'list' });
                      else setViewerMode(c.key);
                    }}
                    style={[styles.capItem, on && styles.capItemOn]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={c.label}
                  >
                    <Ionicons name={c.icon} size={17} color={on ? colors.amber : colors.onDark} />
                    <Text style={[styles.capLabel, on && { color: colors.amber }]}>{c.label}</Text>
                    {c.key === 'list' && manifest && manifest.pins.length > 0 ? (
                      <View style={[styles.capCount, manifest.pins.length >= 10 && styles.capCountWide]}>
                        <Text style={styles.capCountText}>{manifest.pins.length > 99 ? '99+' : manifest.pins.length}</Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </Animated.View>

      {manifest ? (
        <PinBottomSheet
          spaceId={manifest.id}
          manifest={manifest}
          state={sheet}
          bottomInset={insets.bottom}
          onClose={() => changeSheet(null)}
          onChange={changeSheet}
          editStatus={editStatus}
          onReposition={startReposition}
          onPersisted={(next, action) => {
            const previous = manifestRef.current;
            manifestRef.current = next;
            setManifest(next);
            sendLoad(next); // same spaceId + splatUrl -> in-place pin refresh, no geometry reload
            bumpVault();
            const curSheet = sheetRef.current;
            if (action === 'saved') {
              if ((next.pending_pins?.length ?? 0) > (previous?.pending_pins?.length ?? 0)) {
                showToast('已保存到待处理草稿', {tone:'warn',detail:'腾出锚点位置后可移入空间'});
                setSheet({kind:'list'});
                setViewerMode('orbit');
                return;
              }
              const added = next.pins.find(p=>!previous?.pins.some(old=>old.id===p.id));
              const saved = added?.id ?? (curSheet?.kind === 'edit' ? curSheet.pinId : next.pins[next.pins.length - 1]?.id);
              showToast('记忆已保存', {
                tone: 'success',
                detail: localOnly || !isOnline() ? '已保存在手机' : '已保存在手机 · 同步中',
              });
              if (curSheet) setSheet(saved ? { kind: 'view', pinId: saved } : null);
              if (mode === 'pin') setViewerMode('orbit');
            } else {
              showToast('记忆已删除', { tone: 'info' });
              if (curSheet) setSheet({ kind: 'list' });
            }
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.viewport },
  web: { flex: 1, backgroundColor: colors.viewport },
  center: { alignItems: 'center', justifyContent: 'center' },
  fatal: { color: colors.onDarkMuted, fontSize: 14, textAlign: 'center', marginTop: spacing.lg, paddingHorizontal: spacing.xxl, lineHeight: 21 },
  fatalBtn: {
    marginTop: spacing.xl,
    paddingHorizontal: spacing.xl,
    height: 44,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    justifyContent: 'center',
  },
  fatalBtnText: { color: colors.white, fontWeight: '700', fontSize: 15 },
  crash: { backgroundColor: colors.viewport, paddingHorizontal: spacing.xl },
  crashIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.amberSoft,
  },
  crashTitle: { color: colors.onDark, fontSize: 18, fontWeight: '700', marginTop: spacing.lg },
  crashGhost: { marginTop: spacing.md, paddingHorizontal: spacing.xl, height: TOUCH_MIN, justifyContent: 'center' },
  crashGhostText: { color: colors.onDarkMuted, fontSize: 14, fontWeight: '600' },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  titleGroup: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flex: 1, minWidth: 0 },
  titlePill: {
    flexShrink: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: Platform.OS === 'ios' ? colors.glassDark : colors.glassDarkStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  title: { color: colors.onDark, fontSize: 15, fontWeight: '700' },
  subRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 1, minWidth: 0 },
  date: { ...mono, fontSize: 11, color: colors.onDarkMuted, flexShrink: 0 },
  place: { fontSize: 11, color: colors.onDarkMuted, flexShrink: 1 },
  titlePillWide: { maxWidth: 560 },
  rightCol: { gap: spacing.sm },
  glassBtn: {
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    borderRadius: TOUCH_MIN / 2,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    backgroundColor: Platform.OS === 'ios' ? colors.glassDark : colors.glassDarkStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  glassBtnActive: { borderColor: colors.amberMuted },
  pinHint: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '90%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.lg,
    height: 34,
    borderRadius: radius.pill,
    backgroundColor: colors.glassDark,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.amberMuted,
  },
  pinHintText: { color: colors.onDark, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  cancelMove: { minHeight: TOUCH_MIN, paddingHorizontal: spacing.lg, flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  capsuleWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  capsule: {
    flexDirection: 'row',
    padding: 5,
    gap: 2,
    borderRadius: radius.pill,
    overflow: 'hidden',
    backgroundColor: Platform.OS === 'ios' ? colors.glassDark : colors.glassDarkStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  capItem: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    minWidth: 68,
    paddingHorizontal: spacing.sm,
    height: 50,
    borderRadius: radius.pill,
  },
  capItemOn: { backgroundColor: colors.amberSoft },
  capLabel: { color: colors.onDark, fontSize: 11, fontWeight: '600' },
  capCount: {
    position: 'absolute',
    top: 3,
    right: 10,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 4,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.amber,
  },
  /** Two / three digits grow leftwards instead of covering the label. */
  capCountWide: { right: 4 },
  capCountText: { ...mono, fontSize: 10, lineHeight: 12, fontWeight: '700', color: colors.white },
  pressed: { opacity: 0.88, transform: [{ scale: 0.97 }] },
  veil: { backgroundColor: colors.viewport, gap: spacing.md, paddingHorizontal: spacing.xxl },
  veilTitle: { color: colors.onDark, fontSize: 14, fontWeight: '600', marginTop: spacing.sm },
  veilTrack: { width: 180, height: 3, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.hairlineDark },
  veilFill: { height: '100%', backgroundColor: colors.amber },
  veilPct: { ...mono, fontSize: 12, color: colors.onDarkMuted },
  veilSub: { fontSize: 12, color: colors.onDarkMuted, maxWidth: 280 },
});
