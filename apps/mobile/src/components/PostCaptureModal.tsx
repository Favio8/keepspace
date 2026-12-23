/**
 * Post-capture sheet: title (default "YYYY-MM-DD · 地点"), optional GPS place, ambient-audio
 * toggle, reconstruction engine (first-class gsplat / brush switch when the node offers both,
 * defaulting to the node's active engine) and preset with engine-aware hints, then
 * "加入上传队列" -> uploadQueue.enqueueCapture.
 */
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system';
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
import { useStore } from '../state/store';
import { enqueueCapture } from '../services/uploadQueue';
import { colors, mono, radius, spacing, type } from '../theme/tokens';
import { MANIFEST_LIMITS, UPLOAD_LIMITS, type CapturePreset, type EngineName, type SpaceLocation } from '../types/contracts';
import { defaultCaptureTitle, formatBytes, formatSeconds, isoWithOffset } from '../utils/format';
import { showToast } from './Toast';

export interface CaptureResult {
  uri: string;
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
  { key: 'balanced', label: '均衡' },
  { key: 'high', label: '高清' },
];

/** Preset hints follow the engine that will actually run the job (frames · time · SH degree). */
const PRESET_HINTS: Record<'gsplat' | 'brush' | 'default', Record<CapturePreset, string>> = {
  gsplat: { fast: '60 帧 · ~4 分钟 · SH2', balanced: '100 帧 · ~9 分钟 · SH3 推荐', high: '150 帧 · 极致 2K · SH3' },
  brush: { fast: '45 帧 · ~3 分钟预览', balanced: '80 帧 · 本地均衡 · SH1', high: '120 帧 · 本地高清 · SH3' },
  default: { fast: '45 帧 · ~2 分钟预览', balanced: '80 帧 · 光影推荐', high: '130 帧 · 极致细腻' },
};

const ENGINE_META: Record<EngineName, { label: string; hint: string; icon: keyof typeof Ionicons.glyphMap }> = {
  gsplat: { label: '云端 GPU', hint: 'gsplat · MCMC+SH3 极速', icon: 'cloud-outline' },
  brush: { label: '本地核显', hint: 'brush · 电脑本机重建', icon: 'hardware-chip-outline' },
  mock: { label: '演示', hint: 'mock · 不做真实重建', icon: 'flask-outline' },
};

/** Real engines first, the demo engine always last. */
const ENGINE_ORDER: EngineName[] = ['gsplat', 'brush', 'mock'];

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
  const { availableEngines, nodeDefault } = useStore(nodeStore, (s) => ({
    availableEngines: s.pairing?.available_engines ?? EMPTY,
    nodeDefault: s.health?.engine ?? s.pairing?.engine ?? null,
  }));
  const engines = ENGINE_ORDER.filter((e) => availableEngines.includes(e));
  const realEngines = engines.filter((e) => e !== 'mock');
  /** Two real engines (e.g. gsplat + brush): first-class switcher. One real + mock: tucked away. */
  const showEngineSwitch = realEngines.length > 1;
  const showAdvanced = !showEngineSwitch && engines.length > 1;
  const defaultEngine: EngineName | null =
    isEngineName(nodeDefault) && engines.includes(nodeDefault)
      ? nodeDefault
      : showEngineSwitch
        ? realEngines[0]
        : isEngineName(nodeDefault)
          ? nodeDefault
          : null;
  /** Engine the job will actually run on (drives preset hints). */
  const effectiveEngine: EngineName | null = engine ?? defaultEngine;
  const [placeText, setPlaceText] = useState('');
  const placeTouchedRef = useRef(false);
  const placeInputRef = useRef<TextInput>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [sizeBytes, setSizeBytes] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleTouchedRef = useRef(false);

  useEffect(() => {
    if (!capture) return;
    setTitle(defaultCaptureTitle(null, capture.startedAt));
    setTitleTouched(false);
    titleTouchedRef.current = false;
    setLocation(null);
    setLocError(null);
    setPlaceText('');
    placeTouchedRef.current = false;
    setAdvancedOpen(false);
    setExtractAudio(!capture.muted);
    setPreset('balanced');
    setEngine(null);
    setError(null);
    setSaving(false);
    FileSystem.getInfoAsync(capture.uri)
      .then((info) => setSizeBytes(info.exists && !info.isDirectory ? info.size : 0))
      .catch(() => setSizeBytes(0));
  }, [capture]);

  const fetchLocation = async (): Promise<void> => {
    if (!capture) return;
    setLocating(true);
    setLocError(null);
    try {
      const enabled = await Location.hasServicesEnabledAsync().catch(() => true);
      if (!enabled) {
        setLocError('系统定位未开启，请开启「位置信息」或直接在下方输入地点');
        placeInputRef.current?.focus();
        return;
      }
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        setLocError('未授予定位权限，可在下方手动输入地点');
        placeInputRef.current?.focus();
        return;
      }
      // 1) Prefer recent cached fix (instant on Wi-Fi-only tablets & non-GMS Android);
      // 2) Try Lowest/network accuracy (fast indoors without GPS satellite lock);
      // 3) Fall back to any cached last-known position before failing gracefully.
      let pos = await Location.getLastKnownPositionAsync({ maxAge: 30 * 60 * 1000 }).catch(() => null);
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
      setLocation({ name, lat, lng });
      // GPS only fills the place name if the user has not typed their own.
      if (!placeTouchedRef.current && name) setPlaceText(name);
      const shownName = placeTouchedRef.current ? placeText.trim() || null : name;
      if (!titleTouchedRef.current) setTitle(defaultCaptureTitle(shownName, capture.startedAt));
    } catch (e) {
      setLocError(e instanceof Error ? e.message : '定位失败，可在下方手动输入地点');
      placeInputRef.current?.focus();
    } finally {
      setLocating(false);
    }
  };

  const submit = async (): Promise<void> => {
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
      await enqueueCapture({
        sourceUri: capture.uri,
        title: clean,
        capturedAt: isoWithOffset(capture.startedAt),
        location: finalLocation,
        extractAudio: extractAudio && !capture.muted,
        preset,
        engine: showEngineSwitch ? effectiveEngine : showAdvanced ? engine : null,
        durationSec: capture.durationSec,
      });
      await FileSystem.deleteAsync(capture.uri, { idempotent: true }).catch(() => undefined);
      showToast('已加入上传队列', {
        tone: 'success',
        detail: isOnline() ? '正在校验并分片上传' : '节点离线 · 连接后自动续传',
      });
      onQueued();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  const confirmDiscard = (): void => {
    Alert.alert('放弃这段录像？', '录像将从手机删除，无法恢复。', [
      { text: '保留', style: 'cancel' },
      {
        text: '放弃',
        style: 'destructive',
        onPress: () => {
          if (capture) void FileSystem.deleteAsync(capture.uri, { idempotent: true }).catch(() => undefined);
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
                <Text style={styles.warnText}>视频短于 10 秒，视角可能不足，重建效果会受影响。仍可加入队列。</Text>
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

            <Pressable style={styles.row} onPress={() => void fetchLocation()} disabled={locating} accessibilityRole="button">
              <Ionicons name="navigate-outline" size={18} color={location ? colors.amber : colors.stone} />
              <View style={styles.rowText}>
                <Text style={styles.rowTitle}>{location ? location.name ?? '已记录坐标' : '记录拍摄地点'}</Text>
                <Text style={styles.rowSub}>
                  {location && location.lat != null && location.lng != null
                    ? `${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}`
                    : locError ?? '可选 · 使用 GPS 获取当前位置'}
                </Text>
              </View>
              {locating ? (
                <ActivityIndicator color={colors.amber} />
              ) : location ? (
                <Pressable
                  onPress={() => setLocation(null)}
                  hitSlop={12}
                  style={styles.clearBtn}
                  accessibilityRole="button"
                  accessibilityLabel="清除 GPS 坐标"
                >
                  <Ionicons name="close-circle" size={18} color={colors.stoneLight} />
                </Pressable>
              ) : (
                <Ionicons name="chevron-forward" size={16} color={colors.stoneLight} />
              )}
            </Pressable>
            <TextInput
              ref={placeInputRef}
              value={placeText}
              onChangeText={(v) => {
                setPlaceText(v);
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

            {showEngineSwitch ? (
              <>
                <View style={styles.labelRow}>
                  <Text style={[styles.label, styles.labelInline]}>重建引擎</Text>
                  {isEngineName(nodeDefault) ? (
                    <Text style={styles.labelMeta} numberOfLines={1}>
                      节点默认 · {nodeDefault}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.segment} accessibilityRole="radiogroup">
                  {engines.map((key) => {
                    const on = key === effectiveEngine;
                    const meta = ENGINE_META[key];
                    return (
                      <Pressable
                        key={key}
                        onPress={() => setEngine(key)}
                        style={[styles.segItem, styles.engineItem, on && styles.segItemOn, key === 'mock' && styles.segItemDemo]}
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

            <Text style={styles.label}>重建预设</Text>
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

            {showAdvanced ? (
              <>
                <Pressable
                  onPress={() => setAdvancedOpen((v) => !v)}
                  style={styles.disclosure}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: advancedOpen }}
                >
                  <Text style={styles.disclosureText}>高级选项</Text>
                  <Text style={styles.disclosureValue} numberOfLines={1}>
                    {engine ?? (nodeDefault ? `引擎 · ${nodeDefault}` : '引擎 · 节点默认')}
                  </Text>
                  <Ionicons name={advancedOpen ? 'chevron-up' : 'chevron-down'} size={16} color={colors.stone} />
                </Pressable>
                {advancedOpen ? (
                  <>
                    <Text style={[styles.label, styles.labelTight]}>重建引擎</Text>
                    <View style={styles.segment}>
                      {[null, ...engines].map((key) => {
                        const on = key === engine;
                        return (
                          <Pressable
                            key={key ?? 'default'}
                            onPress={() => setEngine(key)}
                            style={[styles.segItem, on && styles.segItemOn]}
                            accessibilityRole="radio"
                            accessibilityState={{ selected: on }}
                          >
                            <Text style={[styles.segLabel, on && styles.segLabelOn]} numberOfLines={1}>
                              {key ?? '跟随节点默认'}
                            </Text>
                            <Text style={[styles.segHint, on && styles.segHintOn]} numberOfLines={1}>
                              {key ? ENGINE_META[key].hint : nodeDefault ? `当前 ${nodeDefault}` : '由节点决定'}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </>
                ) : null}
              </>
            ) : null}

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
                  <Ionicons name="cloud-upload-outline" size={18} color={colors.white} />
                  <Text style={styles.primaryText}>加入上传队列</Text>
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
  rowText: { flex: 1 },
  rowDisabled: { opacity: 0.6 },
  clearBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  placeInput: { marginTop: spacing.sm, height: 46, fontSize: 15 },
  disclosure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.xl,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  disclosureText: { fontSize: 14, fontWeight: '600', color: colors.ink },
  disclosureValue: { ...mono, flex: 1, fontSize: 11, color: colors.stone, textAlign: 'right' },
  labelTight: { marginTop: spacing.md },
  rowTitle: { fontSize: 15, fontWeight: '600', color: colors.ink },
  rowSub: { ...mono, fontSize: 11, color: colors.stone, marginTop: 2 },
  segment: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: radius.md,
    backgroundColor: colors.inkSoft,
    gap: 4,
  },
  segItem: { flex: 1, alignItems: 'center', paddingVertical: spacing.sm, paddingHorizontal: 4, borderRadius: radius.sm + 2 },
  segItemOn: { backgroundColor: colors.card },
  /** The demo engine stays visibly secondary next to the real ones. */
  segItemDemo: { flex: 0.8 },
  engineItem: { minHeight: 56, justifyContent: 'center' },
  engineHead: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '100%' },
  segLabel: { fontSize: 14, fontWeight: '600', color: colors.stone, flexShrink: 1 },
  segLabelOn: { color: colors.ink },
  segHint: { fontSize: 10, lineHeight: 14, color: colors.stoneLight, marginTop: 2, textAlign: 'center' },
  segHintOn: { color: colors.amber },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.sm,
    marginTop: spacing.xl,
    marginBottom: spacing.sm,
  },
  labelInline: { marginTop: 0, marginBottom: 0 },
  labelMeta: { ...mono, fontSize: 11, color: colors.stone, flexShrink: 1 },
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
