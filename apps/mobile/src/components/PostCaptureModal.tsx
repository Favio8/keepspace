/**
 * Post-capture sheet: title (default "YYYY-MM-DD · 地点"), optional GPS place, ambient-audio
 * toggle, "生成方式" (consumer-labelled 云端加速 / 电脑本地 switch when the node offers two real
 * engines; the demo engine is never offered next to a real one) and "画质选择" with
 * engine-aware hints, then "开始生成 3D 空间" -> uploadQueue.enqueueCapture.
 */
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system';
import { shareAsync } from 'expo-sharing';
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { isOnline, nodeStore } from '../services/nodeService';
import { enqueueCapture, forgetTemporaryTake } from '../services/uploadQueue';
import { useStore } from '../state/store';
import { getSetting, setSetting } from '../storage/database';
import { colors, mono, radius, spacing, type } from '../theme/tokens';

const CACHED_ENGINES_KEY = 'node_available_engines';
const CACHED_DEFAULT_ENGINE_KEY = 'node_default_engine';
import { MANIFEST_LIMITS, UPLOAD_LIMITS, type CapturePreset, type EngineName, type SpaceLocation } from '../types/contracts';
import { defaultCaptureTitle, formatBytes, formatSeconds, isoWithOffset } from '../utils/format';
import { showToast } from './Toast';

export interface CaptureResult {
  uri: string;
  temporary?: boolean;
  durationSec: number;
  startedAt: Date;
  /** Recorded without audio (user chose silent capture, or microphone permission denied). */
  muted?: boolean;
  /** Why the take is silent: 'user' = toggled off on the capture screen, 'permission' = mic not granted. */
  mutedReason?: 'permission' | 'user';
}

export interface PostCaptureModalProps {
  capture: CaptureResult | null;
  onQueued: () => void;
  onDiscard: () => void;
}

const PRESETS: Array<{ key: CapturePreset; label: string }> = [
  { key: 'fast', label: '快速' },
  { key: 'balanced', label: '标准' },
  { key: 'high', label: '超清' },
];

/** Consumer preset hints follow the engine that will actually run the job (no frames / SH jargon). */
const PRESET_HINTS: Record<'gsplat' | 'brush' | 'default', Record<CapturePreset, string>> = {
  gsplat: { fast: '约 4 分钟', balanced: '推荐 · 约 9 分钟', high: '细节最佳' },
  brush: { fast: '约 3 分钟预览', balanced: '推荐 · 均衡清晰', high: '细节更丰富' },
  default: { fast: '快速预览', balanced: '推荐 · 均衡', high: '极致细腻' },
};

const ENGINE_META: Record<EngineName, { label: string; hint: string; icon: keyof typeof Ionicons.glyphMap }> = {
  gsplat: { label: '云端加速', hint: '更快 · 细节更细腻', icon: 'cloud-outline' },
  brush: { label: '电脑本地', hint: '完全离线 · 仅用本机', icon: 'hardware-chip-outline' },
  mock: { label: '演示', hint: '演示模式 · 不生成真实场景', icon: 'flask-outline' },
};

/** Real engines first, the demo engine always last. */
const ENGINE_ORDER: EngineName[] = ['brush', 'gsplat', 'mock'];

const EMPTY: string[] = [];

function isEngineName(v: string | null | undefined): v is EngineName {
  return v === 'brush' || v === 'mock' || v === 'gsplat';
}

function presetHint(engine: EngineName | null, preset: CapturePreset): string {
  const table = engine === 'gsplat' || engine === 'brush' ? PRESET_HINTS[engine] : PRESET_HINTS.default;
  return table[preset];
}

function placeName(addr: Location.LocationGeocodedAddress | undefined): string | null {
  if (!addr) return null;
  const parts = [addr.city ?? addr.subregion ?? addr.region, addr.district, addr.name ?? addr.street].filter(
    (p): p is string => typeof p === 'string' && p.trim().length > 0,
  );
  const unique = parts.filter((p, i) => parts.indexOf(p) === i);
  return unique.length ? unique.slice(0, 2).join(' · ').slice(0, MANIFEST_LIMITS.locationNameMax) : null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('定位超时')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function PostCaptureModal({ capture, onQueued, onDiscard }: PostCaptureModalProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [location, setLocation] = useState<SpaceLocation | null>(null);
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);
  const [extractAudio, setExtractAudio] = useState(true);
  const [preset, setPreset] = useState<CapturePreset>('balanced');
  const [engine, setEngine] = useState<EngineName | null>(null);
  const [cachedEngines, setCachedEngines] = useState<string[]>(EMPTY);
  const [cachedDefault, setCachedDefault] = useState<string | null>(null);
  const { liveEngines, liveDefault } = useStore(nodeStore, (s) => ({
    liveEngines: s.pairing?.available_engines ?? EMPTY,
    liveDefault: s.health?.engine ?? s.pairing?.engine ?? null,
  }));

  // Persist last known engines + default engine to SQLite so offline capture keeps the switcher.
  useEffect(() => {
    let alive = true;
    Promise.all([getSetting(CACHED_ENGINES_KEY), getSetting(CACHED_DEFAULT_ENGINE_KEY)])
      .then(([rawList, rawDef]) => {
        if (!alive) return;
        if (rawList) {
          try {
            const parsed: unknown = JSON.parse(rawList);
            if (Array.isArray(parsed)) setCachedEngines(parsed.filter((v): v is string => typeof v === 'string'));
          } catch {
            // ignore corrupt cached list
          }
        }
        if (rawDef) setCachedDefault(rawDef);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (liveEngines.length > 0) {
      setCachedEngines(liveEngines);
      void setSetting(CACHED_ENGINES_KEY, JSON.stringify(liveEngines)).catch(() => undefined);
    }
  }, [liveEngines]);

  useEffect(() => {
    if (liveDefault) {
      setCachedDefault(liveDefault);
      void setSetting(CACHED_DEFAULT_ENGINE_KEY, liveDefault).catch(() => undefined);
    }
  }, [liveDefault]);

  const availableEngines = liveEngines.length > 0 ? liveEngines : cachedEngines;
  const nodeDefault = liveDefault ?? cachedDefault;
  const engines = ENGINE_ORDER.filter(e => availableEngines.includes(e));
  const visibleEngines = engines.length ? engines : (isEngineName(nodeDefault) ? [nodeDefault] : ['brush', 'mock'] as EngineName[]);
  const local = visibleEngines.includes('brush') ? 'brush' : visibleEngines.includes('mock') ? 'mock' : null;
  const effectiveEngine = engine && visibleEngines.includes(engine) ? engine : local;
  const [placeText, setPlaceText] = useState('');
  const placeTextRef = useRef('');
  const placeTouchedRef = useRef(false);
  const placeInputRef = useRef<TextInput>(null);
  const [sizeBytes, setSizeBytes] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleTouchedRef = useRef(false);
  /** Incremented per capture instance (and on close) so stale async GPS/stat callbacks are ignored. */
  const captureTokenRef = useRef(0);

  useEffect(() => {
    const token = ++captureTokenRef.current;
    if (!capture) {
      setLocating(false);
      return;
    }
    setTitle(defaultCaptureTitle(null, capture.startedAt));
    setTitleTouched(false);
    titleTouchedRef.current = false;
    setLocation(null);
    setLocating(false);
    setLocError(null);
    setPlaceText('');
    placeTextRef.current = '';
    placeTouchedRef.current = false;
    setExtractAudio(!capture.muted);
    setPreset('balanced');
    setEngine(null);
    setError(null);
    setSaving(false);
    FileSystem.getInfoAsync(capture.uri)
      .then((info) => {
        if (captureTokenRef.current !== token) return;
        setSizeBytes(info.exists && !info.isDirectory ? info.size : 0);
      })
      .catch(() => {
        if (captureTokenRef.current !== token) return;
        setSizeBytes(0);
      });
  }, [capture]);

  const fetchLocation = async (): Promise<void> => {
    if (!capture) return;
    const token = captureTokenRef.current;
    const startedAt = capture.startedAt;
    setLocating(true);
    setLocError(null);
    try {
      const enabled = await Location.hasServicesEnabledAsync().catch(() => true);
      if (captureTokenRef.current !== token) return;
      if (!enabled) {
        setLocError('系统定位未开启，请开启「位置信息」或直接在下方输入地点');
        placeInputRef.current?.focus();
        return;
      }
      const perm = await Location.requestForegroundPermissionsAsync();
      if (captureTokenRef.current !== token) return;
      if (perm.status !== 'granted') {
        setLocError('未授予定位权限，可在下方手动输入地点');
        placeInputRef.current?.focus();
        return;
      }
      // 1) Prefer recent cached fix (instant on Wi-Fi-only tablets & non-GMS Android);
      // 2) Try Lowest/network accuracy (fast indoors without GPS satellite lock);
      // 3) Fall back to any cached last-known position before failing gracefully.
      let pos = await Location.getLastKnownPositionAsync({ maxAge: 30 * 60 * 1000 }).catch(() => null);
      if (captureTokenRef.current !== token) return;
      if (!pos) {
        try {
          pos = await withTimeout(
            Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Lowest }),
            6000,
          );
        } catch {
          pos = await Location.getLastKnownPositionAsync().catch(() => null);
        }
      }
      if (captureTokenRef.current !== token) return;
      if (!pos) {
        setLocError('当前室内暂无定位信号，可直接在下方手动输入地点');
        placeInputRef.current?.focus();
        return;
      }
      const lat = Math.round(pos.coords.latitude * 1e6) / 1e6;
      const lng = Math.round(pos.coords.longitude * 1e6) / 1e6;
      let name: string | null = null;
      try {
        // Android Geocoder needs network/GMS; keep timeout tight so coordinates still save fast.
        name = placeName((await withTimeout(Location.reverseGeocodeAsync({ latitude: lat, longitude: lng }), 3000))[0]);
      } catch {
        name = null;
      }
      if (captureTokenRef.current !== token) return;
      setLocation({ name, lat, lng });
      // GPS only fills the place name if the user has not typed their own.
      if (!placeTouchedRef.current && name) {
        setPlaceText(name);
        placeTextRef.current = name;
      }
      const shownName = placeTouchedRef.current ? placeTextRef.current.trim() || null : name;
      if (!titleTouchedRef.current) setTitle(defaultCaptureTitle(shownName, startedAt));
    } catch (e) {
      if (captureTokenRef.current !== token) return;
      setLocError(e instanceof Error ? e.message : '定位失败，可在下方手动输入地点');
      placeInputRef.current?.focus();
    } finally {
      if (captureTokenRef.current === token) setLocating(false);
    }
  };

  const submit = async (cloudConfirmed = false): Promise<void> => {
    if (!effectiveEngine) { setError('请选择生成方式'); return; }
    if (effectiveEngine === 'gsplat' && !cloudConfirmed) {
      Alert.alert('使用 Colab 云端 GPU？', '将发送抽帧图片和稀疏点云，可能消耗付费算力。原始录像与声音保留在本地。', [
        { text: '取消', style: 'cancel' }, { text: '使用云端', onPress: () => void submit(true) },
      ]);
      return;
    }
    if (!capture || saving) return;
    const clean = title.trim().slice(0, MANIFEST_LIMITS.titleMax);
    if (!clean) {
      setError('请填写空间标题');
      return;
    }
    setSaving(true);
    setError(null);
    const typedPlace = placeText.trim().slice(0, MANIFEST_LIMITS.locationNameMax) || null;
    const finalLocation: SpaceLocation | null =
      location || typedPlace
        ? { name: typedPlace ?? location?.name ?? null, lat: location?.lat ?? null, lng: location?.lng ?? null }
        : null;
    try {
      const saved = await enqueueCapture({
        sourceUri: capture.uri,
        title: clean,
        capturedAt: isoWithOffset(capture.startedAt),
        location: finalLocation,
        extractAudio: extractAudio && !capture.muted,
        preset,
        engine: effectiveEngine,
        durationSec: capture.durationSec,
      });
      if (saved.status === 'failed') {
        showToast('录像已保存', { tone: 'warn', detail: saved.error ?? '请检查上传队列' });
        onQueued();
        return;
      }
      showToast('已开始上传', {
        tone: 'success',
        detail: isOnline() ? '正在传到电脑生成 3D 空间' : '录像已保存，连上电脑后自动上传',
      });
      onQueued();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const confirmDiscard = (): void => {
    if (saving) return;
    Alert.alert('放弃这段录像？', '录像将从手机删除，无法恢复。', [
      { text: '保留', style: 'cancel' },
      {
        text: '放弃',
        style: 'destructive',
        onPress: () => {
          if (capture) void FileSystem.deleteAsync(capture.uri, { idempotent: true })
            .then(() => forgetTemporaryTake(capture.uri)).catch(() => undefined);
          onDiscard();
        },
      },
    ]);
  };

  const short = (capture?.durationSec ?? 0) < UPLOAD_LIMITS.minRecommendedDurationSec;

  return (
    <Modal
      visible={!!capture}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={confirmDiscard}
    >
      <KeyboardAvoidingView behavior="height" style={styles.backdrop}>
        <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.lg }]}>
          <View style={styles.grabber} />
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            <Text style={styles.heading}>保存这段空间</Text>
            {capture?.temporary && <>
              <Text style={styles.error}>录像仍在系统临时目录，退出后可能丢失。请立即导出，或释放空间后重试保存。</Text>
              <Pressable disabled={saving} onPress={() => void shareAsync(capture.uri,{mimeType:'video/mp4'})
                .catch(() => setError('导出失败，请勿关闭此页面，释放存储后重试'))} accessibilityRole="button">
                <Text style={styles.ghostText}>立即导出原片</Text>
              </Pressable>
            </>}
            <View style={styles.statsRow}>
              <View style={styles.stat}>
                <Ionicons name="time-outline" size={13} color={colors.stone} />
                <Text style={styles.statText}>{formatSeconds(capture?.durationSec ?? 0)}</Text>
              </View>
              <View style={styles.stat}>
                <Ionicons name="document-outline" size={13} color={colors.stone} />
                <Text style={styles.statText}>{formatBytes(sizeBytes)}</Text>
              </View>
            </View>
            {short ? (
              <View style={styles.warn}>
                <Ionicons name="alert-circle-outline" size={16} color={colors.warn} />
                <Text style={styles.warnText}>视频短于 10 秒，视角可能不足，生成效果会受影响。仍可继续。</Text>
              </View>
            ) : null}

            <Text style={styles.label}>标题</Text>
            <TextInput
              value={title}
              onChangeText={(v) => {
                setTitle(v);
                setTitleTouched(true);
                titleTouchedRef.current = true;
              }}
              maxLength={MANIFEST_LIMITS.titleMax}
              style={styles.input}
              placeholder="YYYY-MM-DD · 地点"
              placeholderTextColor={colors.stoneLight}
            />
            {titleTouched ? null : <Text style={styles.help}>默认按「日期 · 地点」命名，可随时修改</Text>}

            <View style={styles.row}>
              <Pressable
                style={styles.rowMain}
                onPress={() => void fetchLocation()}
                disabled={locating}
                accessibilityRole="button"
              >
                <Ionicons name="navigate-outline" size={18} color={location ? colors.amber : colors.stone} />
                <View style={styles.rowText}>
                  <Text style={styles.rowTitle} numberOfLines={1}>
                    {location ? location.name ?? '已记录当前位置' : '记录拍摄地点'}
                  </Text>
                  <Text style={styles.rowSub}>
                    {location
                      ? location.name
                        ? '已自动获取位置'
                        : '可在下方补充地点名称'
                      : locError ?? '可选 · 使用 GPS 获取当前位置'}
                  </Text>
                </View>
                {locating ? (
                  <ActivityIndicator color={colors.amber} />
                ) : !location ? (
                  <Ionicons name="chevron-forward" size={16} color={colors.stoneLight} />
                ) : null}
              </Pressable>
              {!locating && location ? (
                <Pressable
                  onPress={() => setLocation(null)}
                  hitSlop={12}
                  style={styles.clearBtn}
                  accessibilityRole="button"
                  accessibilityLabel="清除位置"
                >
                  <Ionicons name="close-circle" size={18} color={colors.stoneLight} />
                </Pressable>
              ) : null}
            </View>
            <TextInput
              ref={placeInputRef}
              value={placeText}
              onChangeText={(v) => {
                setPlaceText(v);
                placeTextRef.current = v;
                placeTouchedRef.current = true;
                if (!titleTouchedRef.current && capture) setTitle(defaultCaptureTitle(v.trim() || null, capture.startedAt));
              }}
              maxLength={MANIFEST_LIMITS.locationNameMax}
              style={[styles.input, styles.placeInput]}
              placeholder="地点名称（可选），例如：东区宿舍 402"
              placeholderTextColor={colors.stoneLight}
              returnKeyType="done"
            />

            <View style={[styles.row, capture?.muted && styles.rowDisabled]}>
              <Ionicons
                name={capture?.muted ? 'mic-off-outline' : 'musical-notes-outline'}
                size={18}
                color={extractAudio && !capture?.muted ? colors.amber : colors.stone}
              />
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>同步提取现场环境音</Text>
                <Text style={styles.rowSub}>
                  {capture?.muted
                    ? capture.mutedReason === 'user'
                      ? '拍摄时已选择静音录制，未包含现场环境音'
                      : '本段为静音录制（未授予麦克风权限），没有可提取的环境音'
                    : '回顾空间时循环播放，营造沉浸感'}
                </Text>
              </View>
              <Switch
                value={extractAudio && !capture?.muted}
                onValueChange={setExtractAudio}
                disabled={!!capture?.muted}
                trackColor={{ false: colors.border, true: colors.amberMuted }}
                thumbColor={extractAudio && !capture?.muted ? colors.amber : colors.card}
              />
            </View>

            {visibleEngines.length > 0 ? (
              <>
                <Text style={styles.label}>生成方式</Text>
                <View style={styles.segment} accessibilityRole="radiogroup">
                  {visibleEngines.map((key) => {
                    const on = key === effectiveEngine;
                    const meta = ENGINE_META[key];
                    return (
                      <Pressable
                        key={key}
                        onPress={() => setEngine(key)}
                        style={[styles.segItem, styles.engineItem, on && styles.segItemOn]}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: on }}
                        accessibilityLabel={`${meta.label}，${meta.hint}`}
                      >
                        <View style={styles.engineHead}>
                          <Ionicons name={meta.icon} size={14} color={on ? colors.amber : colors.stone} />
                          <Text style={[styles.segLabel, on && styles.segLabelOn]} numberOfLines={1}>
                            {meta.label}
                          </Text>
                        </View>
                        <Text style={[styles.segHint, on && styles.segHintOn]} numberOfLines={2}>
                          {meta.hint}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}

            <Text style={styles.label}>画质选择</Text>
            <View style={styles.segment} accessibilityRole="radiogroup">
              {PRESETS.map((p) => {
                const on = p.key === preset;
                return (
                  <Pressable
                    key={p.key}
                    onPress={() => setPreset(p.key)}
                    style={[styles.segItem, on && styles.segItemOn]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                  >
                    <Text style={[styles.segLabel, on && styles.segLabelOn]}>{p.label}</Text>
                    <Text style={[styles.segHint, on && styles.segHintOn]} numberOfLines={2}>
                      {presetHint(effectiveEngine, p.key)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {error ? <Text style={styles.error}>{error}</Text> : null}
          </ScrollView>

          <View style={styles.footer}>
            <Pressable onPress={confirmDiscard} style={styles.ghostBtn} disabled={saving} accessibilityRole="button">
              <Text style={styles.ghostText}>放弃</Text>
            </Pressable>
            <Pressable
              onPress={() => void submit()}
              style={({ pressed }) => [styles.primaryBtn, (pressed || saving) && { opacity: 0.85 }]}
              disabled={saving}
              accessibilityRole="button"
            >
              {saving ? (
                <ActivityIndicator color={colors.white} />
              ) : (
                <>
                  <Ionicons name="cube-outline" size={18} color={colors.white} />
                  <Text style={styles.primaryText}>{capture?.temporary ? '重试保存并生成' : '开始生成 3D 空间'}</Text>
                </>
              )}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.glassDark },
  sheet: {
    width: '100%',
    maxWidth: 600,
    alignSelf: 'center',
    backgroundColor: colors.paper,
    borderTopLeftRadius: radius.lg + 4,
    borderTopRightRadius: radius.lg + 4,
    maxHeight: '88%',
  },
  grabber: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.border,
    marginTop: spacing.sm,
  },
  body: { paddingHorizontal: spacing.xl, paddingTop: spacing.lg, paddingBottom: spacing.md },
  heading: { ...type.title, fontSize: 20 },
  statsRow: { flexDirection: 'row', gap: spacing.lg, marginTop: spacing.sm },
  stat: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  statText: { ...mono, fontSize: 12, color: colors.stone },
  warn: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    marginTop: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warnSoft,
  },
  warnText: { flex: 1, fontSize: 12, color: colors.ink, lineHeight: 18 },
  label: { ...type.label, marginTop: spacing.xl, marginBottom: spacing.sm },
  input: {
    height: 48,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    fontSize: 16,
    color: colors.ink,
  },
  help: { ...type.caption, marginTop: spacing.xs },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginTop: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  rowText: { flex: 1 },
  rowDisabled: { opacity: 0.6 },
  clearBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  placeInput: { marginTop: spacing.sm, height: 46, fontSize: 15 },
  rowTitle: { fontSize: 15, fontWeight: '600', color: colors.ink },
  rowSub: { fontSize: 12, color: colors.stone, marginTop: 2 },
  segment: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: radius.md,
    backgroundColor: colors.inkSoft,
    gap: 4,
  },
  segItem: { flex: 1, alignItems: 'center', paddingVertical: spacing.sm, paddingHorizontal: 4, borderRadius: radius.sm + 2 },
  segItemOn: { backgroundColor: colors.card },
  engineItem: { minHeight: 56, justifyContent: 'center' },
  engineHead: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%' },
  segLabel: { fontSize: 14, fontWeight: '600', color: colors.stone, flexShrink: 1 },
  segLabelOn: { color: colors.ink },
  segHint: { fontSize: 10, lineHeight: 14, color: colors.stoneLight, marginTop: 2, textAlign: 'center' },
  segHintOn: { color: colors.amber },
  error: { color: colors.error, fontSize: 13, marginTop: spacing.md },
  footer: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
  },
  ghostBtn: {
    height: 50,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  ghostText: { fontSize: 15, fontWeight: '600', color: colors.stone },
  primaryBtn: {
    flex: 1,
    height: 50,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  primaryText: { fontSize: 16, fontWeight: '700', color: colors.white },
});
