/** Offline capture. Stop is a local save, even when a computer is online. */
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as FileSystem from 'expo-file-system';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  AppState,
  BackHandler,
  Easing,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PostCaptureModal, type CaptureResult } from '../components/PostCaptureModal';
import { RecordingRing } from '../components/RecordingRing';
import { showToast } from '../components/Toast';
import { useStabilityMonitor } from '../hooks/useStabilityMonitor';
import { enqueueCapture } from '../services/uploadQueue';
import { beginCameraTake, finishCameraTake, CaptureSaveError, type EnqueueParams } from '../services/captureStorage';
import { setCaptureActive } from '../services/nodeService';
import { createStore, useStore, type Store } from '../state/store';
import { getSetting, setSetting } from '../storage/database';
import { colors, mono, radius, spacing, TOUCH_MIN } from '../theme/tokens';
import { CAMERA_STOP_SECONDS as MAX_SEC, recordingBudget, recordingHint, type Movement } from '../utils/captureGuide';
import { formatSeconds, isoWithOffset } from '../utils/format';

export interface CaptureScreenProps {
  onClose: () => void;
  onQueued: (taskId?: string) => void;
}

type Phase = 'idle' | 'preparing' | 'recording' | 'saving';
const RECOMMENDED: [number, number] = [30, 60];
/** CameraX can crash when a recording is stopped immediately after it starts. */
const MIN_RECORD_MS = 1000;
const GUIDE_MAX_W = 520;
/** SQLite `settings` key: the guide was dismissed once, so it starts collapsed afterwards. */
const GUIDE_DISMISSED_KEY = 'capture_guide_dismissed';
/** SQLite `settings` key: record room ambient audio ('1', default) or shoot silently ('0'). */
const RECORD_AUDIO_KEY = 'capture_record_audio';
/** Width reserved for the right-docked controls in compact landscape. */
const SIDE_DOCK_W = 132;
const KEEP_AWAKE_TAG = 'keepspace-capture';
const LOW_DISK_WARN_BYTES = 500 * 1024 * 1024;

const RULES: Array<{ icon: keyof typeof Ionicons.glyphMap; title: string; body: string }> = [
  { icon: 'sync-outline', title: '缓慢环绕 · 退后一步留足画面', body: '绕物体或房间慢慢走一圈，相邻画面保持大量重叠' },
  { icon: 'ban-outline', title: '避开镜面与白墙', body: '镜子、玻璃、纯色墙面缺少纹理，容易生成失败' },
  { icon: 'sunny-outline', title: '光线稳定充足', body: '避免逆光与闪烁灯光，拍摄中不要开关灯' },
];

type Clock = Store<{ sec: number }>;

/** Pulsing red dot (native driver). */
function RecDot(): JSX.Element {
  const pulse = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.25, duration: 600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);
  return <Animated.View style={[styles.recDot, { opacity: pulse }]} />;
}

function TimerPill({ clock }: { clock: Clock }): JSX.Element {
  const sec = useStore(clock, (s) => s.sec);
  return (
    <View style={styles.timerPill}>
      <RecDot />
      <Text style={styles.timerText}>{formatSeconds(sec)}</Text>
      <Text style={styles.timerMax}>/ {formatSeconds(MAX_SEC)}</Text>
    </View>
  );
}

function HintLine({ clock, phase, ready, movement }: {
  clock: Clock;
  phase: Phase;
  ready: boolean;
  movement: Movement;
}): JSX.Element {
  const sec = useStore(clock, s => s.sec);
  const text = phase === 'recording' ? recordingHint(sec, movement)
    : phase === 'saving' ? '正在保存到手机…'
    : phase === 'preparing' ? '正在检查可用空间…'
    : ready ? '轻点开始 · 推荐 30–60 秒' : '相机准备中…';
  return (
    <View style={styles.hintWrap} pointerEvents="none">
      <Text style={[styles.hint, phase === 'recording' && sec >= MAX_SEC - 12 && { color: colors.warn }]}
        numberOfLines={3} accessibilityLiveRegion="polite">{text}</Text>
    </View>
  );
}

function Shutter({
  clock,
  progress,
  recording,
  disabled,
  onPress,
}: {
  clock: Clock;
  progress: Animated.Value;
  recording: boolean;
  disabled: boolean;
  onPress: () => void;
}): JSX.Element {
  const inIdeal = useStore(clock, s => s.sec >= RECOMMENDED[0] && s.sec <= RECOMMENDED[1]);
  return (
    <RecordingRing
      progress={progress}
      maxSec={MAX_SEC}
      recommended={RECOMMENDED}
      inIdeal={inIdeal}
      recording={recording}
      disabled={disabled}
      onPress={onPress}
    />
  );
}

/** Top-bar ambient-audio toggle. Label hides while recording so the timer pill keeps its room. */
function AudioPill({
  on,
  recording,
  onPress,
}: {
  on: boolean;
  recording: boolean;
  onPress: () => void;
}): JSX.Element {
  const label = on ? '录环境声' : '静音拍摄';
  return (
    <Pressable
      onPress={onPress}
      disabled={recording}
      style={({ pressed }) => [
        styles.audioPill,
        on ? styles.audioPillOn : styles.audioPillOff,
        recording && styles.audioPillCompact,
        recording && { opacity: 0.45 },
        pressed && styles.pressed,
      ]}
      hitSlop={4}
      accessibilityRole="switch"
      accessibilityLabel={on ? '录制环境声，点击切换为静音拍摄' : '静音拍摄，点击开启环境声录制'}
      accessibilityState={{ checked: on, disabled: recording }}
    >
      <Ionicons name={on ? 'volume-high-outline' : 'volume-mute-outline'} size={18} color={on ? colors.warn : colors.onDarkMuted} />
      {recording ? null : <Text style={[styles.audioPillText, { color: on ? colors.warn : colors.onDarkMuted }]}>{label}</Text>}
    </Pressable>
  );
}

function PermissionGate({
  needCamera,
  needMic,
  blocked,
  onGrant,
  onClose,
}: {
  needCamera: boolean;
  needMic: boolean;
  blocked: boolean;
  onGrant: () => void;
  onClose: () => void;
}): JSX.Element {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.root, styles.permRoot, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <StatusBar style="light" />
      <Pressable
        onPress={onClose}
        style={[styles.roundBtn, styles.permClose, { top: insets.top + spacing.sm, left: insets.left + spacing.lg }]}
        hitSlop={8}
        accessibilityLabel="返回"
      >
        <Ionicons name="close" size={22} color={colors.onDark} />
      </Pressable>
      <View style={styles.permIcon}>
        <Ionicons name="videocam-outline" size={34} color={colors.amber} />
      </View>
      <Text style={styles.permTitle}>需要相机权限</Text>
      <Text style={styles.permBody}>
        原片保存在手机上。麦克风用于录下环境声，拒绝也能静音拍摄。只有你选择外部设备生成时，才会发送这段视频。
      </Text>
      <View style={styles.permList}>
        <View style={styles.permItem}>
          <Ionicons name={needCamera ? 'ellipse-outline' : 'checkmark-circle'} size={16} color={needCamera ? colors.onDarkMuted : colors.online} />
          <Text style={styles.permItemText}>相机</Text>
        </View>
        <View style={styles.permItem}>
          <Ionicons name={needMic ? 'ellipse-outline' : 'checkmark-circle'} size={16} color={needMic ? colors.onDarkMuted : colors.online} />
          <Text style={styles.permItemText}>麦克风（可选）</Text>
        </View>
      </View>
      <Pressable
        onPress={blocked ? () => void Linking.openSettings() : onGrant}
        style={({ pressed }) => [styles.permBtn, pressed && styles.pressed]}
        accessibilityRole="button"
      >
        <Text style={styles.permBtnText}>{blocked ? '前往系统设置开启' : '授予权限'}</Text>
      </Pressable>
    </View>
  );
}

export function CaptureScreen({ onClose, onQueued }: CaptureScreenProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const [camPerm, requestCam, getCam] = useCameraPermissions();
  const [micPerm, requestMic, getMic] = useMicrophonePermissions();
  const cameraRef = useRef<CameraView>(null);
  const { width: winW, height: winH } = useWindowDimensions();
  const [ready, setReady] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const recording = phase === 'recording';
  const busy = phase !== 'idle';
  // Collapsed until the persisted "dismissed" flag is read, so returning users never see a flash.
  const [guideOpen, setGuideOpen] = useState(false);
  /** User preference (persisted); the effective state also needs the mic permission. */
  const [recordAudio, setRecordAudio] = useState<boolean | null>(null);
  const [result, setResult] = useState<CaptureResult | null>(null);
  const startRef = useRef<number | null>(null);
  const stopRequested = useRef(false);
  /** Synchronous guard: React state is too slow to block a rapid double tap on the shutter. */
  const recordingRef = useRef(false);
  const mountedRef = useRef(true);
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const micAsked = useRef(false);
  const guideDismissed = useRef(false);
  const clock = useMemo(() => createStore({ sec: 0 }), []);
  const ringProgress = useRef(new Animated.Value(0)).current;

  const stability = useStabilityMonitor(recording);
  const glow = useRef(new Animated.Value(0)).current;
  const guideAnim = useRef(new Animated.Value(0)).current;

  const compactLandscape = winW > winH && winH < 520;

  useEffect(() => {
    let alive = true;
    getSetting(GUIDE_DISMISSED_KEY)
      .then((v) => {
        guideDismissed.current = v === '1';
        if (alive && v !== '1' && !recordingRef.current) setGuideOpen(true);
      })
      .catch(() => {
        if (alive && !recordingRef.current) setGuideOpen(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    getSetting(RECORD_AUDIO_KEY)
      .then((v) => {
        if (alive) setRecordAudio(v !== '0');
      })
      .catch(() => { if (alive) setRecordAudio(false); });
    return () => {
      alive = false;
    };
  }, []);

  const rememberGuideDismissed = useCallback(() => {
    if (guideDismissed.current) return;
    guideDismissed.current = true;
    void setSetting(GUIDE_DISMISSED_KEY, '1').catch(() => undefined);
  }, []);

  const closeGuide = useCallback(() => {
    setGuideOpen(false);
    rememberGuideDismissed();
  }, [rememberGuideDismissed]);

  useEffect(() => {
    Animated.timing(glow, { toValue: stability.shaky ? 1 : 0, duration: stability.shaky ? 180 : 420, useNativeDriver: true }).start();
  }, [glow, stability.shaky]);

  useEffect(() => {
    Animated.timing(guideAnim, { toValue: guideOpen ? 1 : 0, duration: 200, useNativeDriver: true }).start();
  }, [guideAnim, guideOpen]);

  // Pause background polling & keep screen awake while the camera records; always release on unmount.
  useEffect(() => {
    setCaptureActive(busy);
    if (busy) {
      void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
    } else {
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    }
    return () => {
      setCaptureActive(false);
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
    };
  }, [busy]);

  // Whole-second clock + native-driven ring + belt-and-braces auto-stop (recordAsync maxDuration is primary).
  useEffect(() => {
    if (!recording) return;
    ringProgress.setValue(0);
    const ring = Animated.timing(ringProgress, {
      toValue: 1,
      duration: MAX_SEC * 1000,
      easing: Easing.linear,
      useNativeDriver: true,
    });
    ring.start();
    const timer = setInterval(() => {
      const s = startRef.current;
      if (s === null || stopRequested.current) return;
      const sec = (performance.now() - s) / 1000;
      clock.set({ sec: Math.floor(sec) });
      if (sec >= MAX_SEC + 0.5 && !stopRequested.current) {
        stopRequested.current = true;
        setPhase('saving');
        cameraRef.current?.stopRecording();
      }
    }, 250);
    return () => {
      clearInterval(timer);
      ring.stop();
    };
  }, [clock, recording, ringProgress]);

  // Hardware back: ignored while recording (never cut a take by accident), else leave capture.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (result) return false; // the modal's onRequestClose handles it
      if (recordingRef.current) {
        showToast(recording ? '请先点击停止录制' : '请稍候', { tone: 'info' });
        return true;
      }
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose, recording, result]);

  const start = useCallback(async () => {
    const cam = cameraRef.current;
    if (!cam || !ready || recordAudio === null || recordingRef.current || AppState.currentState !== 'active') return;
    recordingRef.current = true;
    stopRequested.current = false;
    setPhase('preparing');
    let pending: EnqueueParams | null = null;
    try {
      const freeBytes = await FileSystem.getFreeDiskStorageAsync().catch(() => null);
      if (!mountedRef.current || stopRequested.current || AppState.currentState !== 'active') return;
      const maxFileSize = recordingBudget(freeBytes);
      if (!maxFileSize) {
        showToast('手机存储空间不足', { tone: 'error', detail: '请先清理空间，建议预留 500 MB 以上' });
        return;
      }
      if (freeBytes !== null && freeBytes >= 0 && freeBytes < LOW_DISK_WARN_BYTES) {
        showToast('手机剩余空间不足 500 MB', { tone: 'warn', detail: '空间不足时会提前结束并保存' });
      }
      const at = new Date();
      const extractAudio = recordAudio && !!micPerm?.granted;
      await beginCameraTake(at, extractAudio).catch(() => undefined);
      if (!mountedRef.current || stopRequested.current || AppState.currentState !== 'active' || cam !== cameraRef.current) {
        await finishCameraTake();
        return;
      }
      const startedMs = performance.now();
      startRef.current = startedMs;
      clock.set({ sec: 0 });
      setGuideOpen(false);
      rememberGuideDismissed();
      ringProgress.setValue(0);
      setPhase('recording');
      const video = await cam.recordAsync({ maxDuration: MAX_SEC, maxFileSize });
      if (!video?.uri) throw new Error('相机没有返回录像，请检查存储空间');
      stopRequested.current = true;
      if (mountedRef.current) setPhase('saving');
      pending = {
        sourceUri: video.uri,
        durationSec: Math.max(0, performance.now() - startedMs) / 1000,
        capturedAt: isoWithOffset(at),
        extractAudio,
      };
      // Complete the handoff even when the screen was unmounted during native finalization.
      const task = await enqueueCapture(pending);
      await finishCameraTake();
      if (mountedRef.current) {
        setReady(false);
        onQueued(task.id);
      }
    } catch (error) {
      if (mountedRef.current) {
        const note = error instanceof Error ? error.message : '请检查手机剩余空间';
        if (pending) {
          setReady(false);
          setResult({ take: error instanceof CaptureSaveError ? error.take : pending, note });
        } else {
          showToast('录制失败', { tone: 'error', detail: note });
        }
      }
    } finally {
      if (stopTimer.current) clearTimeout(stopTimer.current);
      stopTimer.current = null;
      recordingRef.current = false;
      startRef.current = null;
      if (mountedRef.current) setPhase('idle');
    }
  }, [clock, micPerm?.granted, onQueued, ready, recordAudio, rememberGuideDismissed, ringProgress]);

  /** The native recorder must be running before we can tell it to stop. Freeze the clock at once. */
  const stop = useCallback(() => {
    if (!recordingRef.current || stopRequested.current) return;
    stopRequested.current = true;
    const startedMs = startRef.current;
    if (startedMs === null) return;
    setPhase('saving');
    const wait = Math.max(0, startedMs + MIN_RECORD_MS - performance.now());
    if (wait === 0) {
      cameraRef.current?.stopRecording();
      return;
    }
    stopTimer.current = setTimeout(() => {
      stopTimer.current = null;
      if (recordingRef.current && startRef.current === startedMs) cameraRef.current?.stopRecording();
    }, wait);
  }, []);

  // Leaving the app mid-take: finish the file cleanly instead of letting the OS kill the camera.
  // Returning to 'active' (e.g. from Android Settings): refresh Camera & Microphone permissions.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        void getCam();
        void getMic();
      } else if (recordingRef.current) {
        stop();
      }
    });
    return () => sub.remove();
  }, [getCam, getMic, stop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (stopTimer.current) clearTimeout(stopTimer.current);
      stopTimer.current = null;
      if (recordingRef.current) {
        stopRequested.current = true;
        try {
          cameraRef.current?.stopRecording();
        } catch {
          // camera already unmounted
        }
      }
    };
  }, []);

  const camGranted = camPerm?.granted ?? false;
  const micGranted = micPerm?.granted ?? false;

  // Microphone is optional: ask once when the camera is already allowed, never block on it.
  useEffect(() => {
    if (!camGranted || !recordAudio || !micPerm || micPerm.granted || !micPerm.canAskAgain || micAsked.current) return;
    if (micPerm.status !== 'undetermined') return;
    micAsked.current = true;
    void requestMic();
  }, [camGranted, micPerm, recordAudio, requestMic]);

  const onShutter = useCallback(() => (recordingRef.current ? stop() : void start()), [start, stop]);
  const effectiveRecordAudio = !!recordAudio && micGranted;

  const saveRecordAudio = useCallback((on: boolean) => {
    setRecordAudio(on);
    void setSetting(RECORD_AUDIO_KEY, on ? '1' : '0').catch(() => undefined);
  }, []);

  const onToggleAudio = useCallback(() => {
    if (recordingRef.current) return; // never flip audio mid-take (CameraX)
    if (effectiveRecordAudio) {
      saveRecordAudio(false);
      showToast('已关闭环境声（静音拍摄）', { tone: 'info' });
      return;
    }
    if (micGranted) {
      saveRecordAudio(true);
      showToast('已开启环境声录制', { tone: 'info' });
      return;
    }
    void (async () => {
      micAsked.current = true;
      const res = await requestMic().catch(() => null);
      if (!mountedRef.current || recordingRef.current) return;
      if (res?.granted) {
        saveRecordAudio(true);
        showToast('已开启环境声录制', { tone: 'info' });
        return;
      }
      Alert.alert('需要麦克风权限', '录制现场环境声需要麦克风权限。可前往系统设置开启，或继续静音拍摄。', [
        { text: '继续静音拍摄', style: 'cancel' },
        { text: '前往设置', onPress: () => void Linking.openSettings() },
      ]);
    })();
  }, [effectiveRecordAudio, micGranted, requestMic, saveRecordAudio]);
  const onCameraReady = useCallback(() => setReady(true), []);
  const onMountError = useCallback((e: { message: string }) => showToast('相机启动失败', { tone: 'error', detail: e.message }), []);

  if (!camPerm || !micPerm || recordAudio === null) {
    return (
      <View style={styles.root}>
        <StatusBar style="light" />
      </View>
    );
  }
  if (!camGranted) {
    const blocked = !camPerm.canAskAgain;
    return (
      <PermissionGate
        needCamera={!camGranted}
        needMic={!micGranted}
        blocked={blocked}
        onClose={onClose}
        onGrant={() => void requestCam().catch(() => showToast('未获得相机权限', { tone: 'warn' }))}
      />
    );
  }

  const topBarH = insets.top + spacing.sm + TOUCH_MIN;
  const guideTop = topBarH + spacing.md;
  const guideWidth = compactLandscape
    ? Math.min(GUIDE_MAX_W, winW - insets.left - insets.right - SIDE_DOCK_W - spacing.lg * 3)
    : Math.min(GUIDE_MAX_W, winW - spacing.lg * 2);
  const guideMaxH = compactLandscape
    ? winH - guideTop - Math.max(insets.bottom, spacing.md) - spacing.sm
    : winH - guideTop - insets.bottom - 260;

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      {!result ? (
        <CameraView
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          facing="back"
          mode="video"
          videoQuality="1080p"
          mute={!effectiveRecordAudio}
          zoom={0}
          onCameraReady={onCameraReady}
          onMountError={onMountError}
        />
      ) : null}

      {/* Amber edge glow when moving too fast (visual only). */}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: glow }]}>
        <LinearGradient colors={[colors.warnGlow, colors.warnClear]} style={[styles.edge, styles.edgeTop]} />
        <LinearGradient colors={[colors.warnClear, colors.warnGlow]} style={[styles.edge, styles.edgeBottom]} />
        <LinearGradient
          colors={[colors.warnGlow, colors.warnClear]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={[styles.edgeV, styles.edgeLeft]}
        />
        <LinearGradient
          colors={[colors.warnClear, colors.warnGlow]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={[styles.edgeV, styles.edgeRight]}
        />
      </Animated.View>

      {/* Top bar */}
      <View
        style={[
          styles.topBar,
          {
            paddingTop: insets.top + spacing.sm,
            paddingLeft: insets.left + spacing.lg,
            paddingRight: insets.right + spacing.lg + (compactLandscape ? SIDE_DOCK_W : 0),
          },
        ]}
      >
        <Pressable
          onPress={onClose}
          disabled={busy}
          style={[styles.roundBtn, busy && { opacity: 0.35 }]}
          hitSlop={8}
          accessibilityLabel="返回相册"
        >
          <Ionicons name="close" size={22} color={colors.onDark} />
        </Pressable>
        {recording ? <TimerPill clock={clock} /> : (
          <Text style={styles.topTitle} numberOfLines={1}>{phase === 'saving' ? '正在保存' : '环绕拍摄'}</Text>
        )}
        <View style={styles.topRight}>
          <AudioPill on={effectiveRecordAudio} recording={busy} onPress={onToggleAudio} />
          <Pressable
            onPress={() => (guideOpen ? closeGuide() : setGuideOpen(true))}
            style={[styles.roundBtn, guideOpen && { backgroundColor: colors.amberSoft }]}
            hitSlop={8}
            accessibilityLabel="拍摄要点"
            accessibilityState={{ expanded: guideOpen }}
          >
            <Ionicons name="bulb-outline" size={20} color={guideOpen ? colors.amber : colors.onDark} />
          </Pressable>
        </View>
      </View>

      {/* Collapsible scanning guide (scrolls when the window is short) */}
      <Animated.View
        pointerEvents={guideOpen ? 'auto' : 'none'}
        style={[
          styles.guide,
          compactLandscape ? { left: insets.left + spacing.lg } : styles.guideCentered,
          { top: guideTop, width: guideWidth, maxHeight: Math.max(160, guideMaxH) },
          {
            opacity: guideAnim,
            transform: [{ translateY: guideAnim.interpolate({ inputRange: [0, 1], outputRange: [-12, 0] }) }],
          },
        ]}
      >
        <View style={styles.guideHead}>
          <Text style={styles.guideTitle}>拍摄要点</Text>
          <Pressable onPress={closeGuide} hitSlop={12} accessibilityLabel="收起拍摄要点" style={styles.guideCollapse}>
            <Ionicons name="chevron-up" size={18} color={colors.onDarkMuted} />
          </Pressable>
        </View>
        <ScrollView bounces={false} showsVerticalScrollIndicator={false} contentContainerStyle={styles.guideBody}>
          {RULES.map((r, i) => (
            <View key={r.title} style={styles.rule}>
              <View style={styles.ruleIndex}>
                <Text style={styles.ruleIndexText}>{i + 1}</Text>
              </View>
              <Ionicons name={r.icon} size={18} color={colors.amber} />
              <View style={{ flex: 1 }}>
                <Text style={styles.ruleTitle}>{r.title}</Text>
                <Text style={styles.ruleBody}>{r.body}</Text>
              </View>
            </View>
          ))}
        </ScrollView>
      </Animated.View>

      {/* Shake warning pill */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.shakePill,
          compactLandscape && { marginRight: SIDE_DOCK_W },
          {
            opacity: glow,
            transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }],
          },
        ]}
      >
        <Ionicons name="hand-left-outline" size={16} color={colors.warn} />
        <Text style={styles.shakeText}>慢一点，画面更清晰</Text>
      </Animated.View>

      {/* Controls: bottom-centered in portrait, docked to the right edge in compact landscape. */}
      {compactLandscape ? (
        <View
          style={[
            styles.sideDock,
            {
              right: insets.right + spacing.md,
              width: SIDE_DOCK_W,
              paddingTop: insets.top + spacing.sm,
              paddingBottom: Math.max(insets.bottom, spacing.md),
            },
          ]}
        >
          <Shutter clock={clock} progress={ringProgress} recording={recording} disabled={!ready || (busy && !recording)} onPress={onShutter} />
          <HintLine clock={clock} phase={phase} ready={ready} movement={stability.movement} />
        </View>
      ) : (
        <View style={[styles.bottom, { paddingBottom: insets.bottom + spacing.xl }]}>
          <HintLine clock={clock} phase={phase} ready={ready} movement={stability.movement} />
          <Shutter clock={clock} progress={ringProgress} recording={recording} disabled={!ready || (busy && !recording)} onPress={onShutter} />
        </View>
      )}

      {result ? <PostCaptureModal capture={result} onQueued={onQueued} onExit={onClose} /> : null}
    </View>
  );
}

const EDGE = 90;

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.viewport },
  pressed: { opacity: 0.85, transform: [{ scale: 0.97 }] },
  edge: { position: 'absolute', left: 0, right: 0, height: EDGE },
  edgeTop: { top: 0 },
  edgeBottom: { bottom: 0 },
  edgeV: { position: 'absolute', top: 0, bottom: 0, width: EDGE * 0.6 },
  edgeLeft: { left: 0 },
  edgeRight: { right: 0 },
  topBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  roundBtn: {
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    borderRadius: TOUCH_MIN / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassDark,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  topTitle: { flexShrink: 1, marginHorizontal: spacing.sm, fontSize: 15, fontWeight: '600', color: colors.onDark },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  timerPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    height: 34,
    borderRadius: radius.pill,
    backgroundColor: colors.glassDark,
  },
  recDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.error },
  timerText: { ...mono, fontSize: 16, fontWeight: '700', color: colors.onDark },
  timerMax: { ...mono, fontSize: 12, color: colors.onDarkMuted },
  guide: {
    position: 'absolute',
    borderRadius: radius.lg,
    backgroundColor: colors.glassDarkStrong,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
    overflow: 'hidden',
  },
  guideCentered: { alignSelf: 'center' },
  guideHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingTop: spacing.sm,
  },
  guideCollapse: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  guideTitle: { fontSize: 13, fontWeight: '700', color: colors.onDark, letterSpacing: 0.4 },
  guideBody: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.md },
  rule: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  ruleIndex: {
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.amberSoft,
    marginTop: 1,
  },
  ruleIndexText: { ...mono, fontSize: 10, fontWeight: '700', color: colors.amber },
  ruleTitle: { fontSize: 14, lineHeight: 20, fontWeight: '600', color: colors.onDark },
  ruleBody: { fontSize: 12, color: colors.onDarkMuted, marginTop: 2, lineHeight: 17 },
  shakePill: {
    position: 'absolute',
    alignSelf: 'center',
    top: '46%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    height: 40,
    borderRadius: radius.pill,
    backgroundColor: colors.glassDark,
    borderWidth: 1,
    borderColor: colors.warnGlow,
  },
  shakeText: { fontSize: 14, fontWeight: '600', color: colors.onDark },
  bottom: { position: 'absolute', left: 0, right: 0, bottom: 0, alignItems: 'center', gap: spacing.lg },
  sideDock: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  hintWrap: { alignSelf: 'center', borderRadius: radius.md, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, backgroundColor: colors.glassDarkStrong, maxWidth: '94%' },
  hint: { fontSize: 13, lineHeight: 18, fontWeight: '600', color: colors.onDark, textAlign: 'center' },
  audioPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minWidth: TOUCH_MIN,
    height: TOUCH_MIN,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  audioPillOn: { backgroundColor: colors.amberGlass, borderColor: colors.amberMuted },
  audioPillOff: { backgroundColor: colors.glassDarkStrong, borderColor: colors.hairlineDark },
  audioPillCompact: { paddingHorizontal: 0, width: TOUCH_MIN },
  audioPillText: { fontSize: 13, fontWeight: '600' },
  permRoot: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xxl },
  permClose: { position: 'absolute' },
  permIcon: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.amberSoft,
    marginBottom: spacing.xl,
  },
  permTitle: { fontSize: 20, fontWeight: '700', color: colors.onDark },
  permBody: { fontSize: 14, color: colors.onDarkMuted, textAlign: 'center', lineHeight: 21, marginTop: spacing.md },
  permList: { flexDirection: 'row', gap: spacing.xl, marginTop: spacing.xl },
  permItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  permItemText: { fontSize: 14, color: colors.onDark },
  permBtn: {
    marginTop: spacing.xxl,
    height: 50,
    paddingHorizontal: spacing.xxl,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permBtnText: { fontSize: 16, fontWeight: '700', color: colors.white },
});
