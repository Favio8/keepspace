/**
 * 3:4 rounded gallery card: cover (local vault file first), bottom gradient scrim with title,
 * date, location micro-tag, pin-count badge and offline/cloud indicator. Optional gyro parallax.
 * While its splat is being downloaded on demand, the card shows the live % and taps cancel.
 */
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { memo, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Animated, Image, Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, mono, radius, shadow, spacing } from '../theme/tokens';
import type { GalleryItem } from '../types/local';
import { formatBytesCompact, formatDate } from '../utils/format';

export interface GalleryCardProps {
  item: GalleryItem;
  width: number;
  tilt: Animated.ValueXY | null;
  downloading: boolean;
  /** 0..1 while an on-demand splat download reports progress; null = unknown / not downloading. */
  progress?: number | null;
  /** Auth headers for remote (http) covers served by the Worker. */
  headers?: Record<string, string>;
  /** Must be a stable callback (memo). */
  onPress: (item: GalleryItem) => void;
}

function CoverPlaceholder(): JSX.Element {
  return (
    <LinearGradient colors={[colors.placeholder, colors.placeholderDeep]} style={StyleSheet.absoluteFill}>
      <View style={styles.placeholderIcon}>
        <Ionicons name="cube-outline" size={34} color={colors.stoneLight} />
      </View>
    </LinearGradient>
  );
}

function GalleryCardImpl({ item, width, tilt, downloading, progress, headers, onPress }: GalleryCardProps): JSX.Element {
  const [broken, setBroken] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;
  const height = Math.round((width * 4) / 3);
  const showCover = !!item.coverUri && !broken;

  // A new cover (re-download, rebuilt space) deserves a fresh attempt.
  useEffect(() => {
    setBroken(false);
  }, [item.coverUri]);

  const parallax = tilt
    ? { transform: [{ translateX: tilt.x }, { translateY: tilt.y }, { scale: 1.08 }] }
    : { transform: [{ scale: 1.0 }] };
  const pressTo = (v: number): void => {
    Animated.spring(scale, { toValue: v, useNativeDriver: true, speed: 40, bounciness: v < 1 ? 0 : 6 }).start();
  };
  const pct = typeof progress === 'number' ? Math.round(progress * 100) : null;
  const deferred = !item.cached && !!item.remoteSplatBytes;
  const recon = item.manifest?.reconstruction ?? item.remote?.reconstruction ?? null;
  const psnr = recon && typeof recon.psnr === 'number' && Number.isFinite(recon.psnr) && recon.psnr > 0 ? recon.psnr : null;
  // One quiet eyebrow: real PSNR when known, else the real engine name (never "mock").
  const quality = psnr !== null ? `${psnr.toFixed(1)} dB` : recon && recon.engine !== 'mock' ? String(recon.engine) : null;

  return (
    <Animated.View style={[styles.card, { width, height, transform: [{ scale }] }]}>
      <Pressable
        onPress={() => onPress(item)}
        onPressIn={() => pressTo(0.97)}
        onPressOut={() => pressTo(1)}
        accessibilityRole="button"
        accessibilityLabel={`${item.title}，${formatDate(item.capturedAt)}${downloading ? '，正在下载，轻点取消' : ''}`}
        style={styles.clip}
      >
        <Animated.View style={[StyleSheet.absoluteFill, parallax]}>
          {showCover ? (
            <Image
              source={{ uri: item.coverUri ?? undefined, headers: item.coverUri?.startsWith('http') ? headers : undefined }}
              style={StyleSheet.absoluteFill}
              resizeMode="cover"
              onError={() => setBroken(true)}
            />
          ) : (
            <CoverPlaceholder />
          )}
        </Animated.View>

        <LinearGradient
          colors={[colors.scrimClear, colors.scrim]}
          locations={[0.35, 1]}
          style={StyleSheet.absoluteFill}
          pointerEvents="none"
        />

        <View style={styles.topRow}>
          <View style={[styles.chip, styles.chipMain, !item.cached && styles.chipCloud]}>
            <Ionicons
              name={item.cached ? 'cloud-done-outline' : deferred ? 'download-outline' : 'cloud-outline'}
              size={11}
              color={item.cached ? colors.onDark : deferred ? colors.amber : colors.onDarkMuted}
            />
            <Text style={styles.chipText} numberOfLines={1}>
              {item.cached ? '离线' : deferred ? `下载 · ${formatBytesCompact(item.remoteSplatBytes ?? 0)}` : '云端'}
            </Text>
          </View>
          <View style={styles.topRight}>
            {item.dirty ? (
              <View style={[styles.chip, styles.chipDirty]}>
                <View style={styles.dirtyDot} />
                <Text style={styles.chipText} numberOfLines={1}>
                  待同步
                </Text>
              </View>
            ) : null}
            {item.pinCount > 0 ? (
              <View style={styles.pinBadge}>
                <Ionicons name="location" size={11} color={colors.white} />
                <Text style={styles.pinText}>{item.pinCount}</Text>
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.bottom}>
          {quality ? (
            <View style={styles.qPill}>
              {psnr !== null ? <View style={styles.qDot} /> : null}
              <Text style={styles.qText} numberOfLines={1}>
                {psnr !== null && recon && recon.engine !== 'mock' ? `${recon.engine} · ${quality}` : quality}
              </Text>
            </View>
          ) : null}
          <Text style={styles.title} numberOfLines={2}>
            {item.title}
          </Text>
          <View style={styles.metaRow}>
            <Text style={styles.date}>{formatDate(item.capturedAt)}</Text>
            {item.locationName ? (
              <View style={styles.locTag}>
                <Ionicons name="navigate-outline" size={9} color={colors.onDarkMuted} />
                <Text style={styles.locText} numberOfLines={1}>
                  {item.locationName}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {downloading ? (
          <View style={styles.loading}>
            {pct === null ? <ActivityIndicator color={colors.onDark} /> : <Text style={styles.loadingPct}>{pct}%</Text>}
            <Text style={styles.loadingText}>正在缓存到手机…</Text>
            {pct !== null ? (
              <View style={styles.loadingTrack}>
                <View style={[styles.loadingFill, { width: `${Math.max(2, pct)}%` }]} />
              </View>
            ) : null}
            <Text style={styles.loadingHint}>轻点取消</Text>
          </View>
        ) : null}
      </Pressable>
    </Animated.View>
  );
}

export const GalleryCard = memo(GalleryCardImpl);

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    ...shadow.card,
  },
  clip: { flex: 1, borderRadius: radius.lg, overflow: 'hidden' },
  placeholderIcon: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingBottom: 40 },
  topRow: {
    position: 'absolute',
    top: spacing.sm,
    left: spacing.sm,
    right: spacing.sm,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.xs,
  },
  topRight: { flexDirection: 'row', gap: spacing.xs, alignItems: 'center', flexShrink: 0 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 7,
    height: 20,
    borderRadius: radius.pill,
    backgroundColor: colors.glassDark,
  },
  /** The status chip yields space first on narrow (360 dp, 2-column) cards. */
  chipMain: { flexShrink: 1, minWidth: 0 },
  chipCloud: { backgroundColor: colors.glassDarkStrong },
  chipDirty: { backgroundColor: colors.glassDark },
  chipText: { fontSize: 10, lineHeight: 13, fontWeight: '600', color: colors.onDark, flexShrink: 1 },
  dirtyDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: colors.warn },
  pinBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 7,
    height: 20,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
  },
  pinText: { ...mono, fontSize: 11, fontWeight: '700', color: colors.white },
  bottom: { position: 'absolute', left: spacing.md, right: spacing.md, bottom: spacing.md },
  qPill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    height: 16,
    paddingHorizontal: 6,
    marginBottom: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.glassDark,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  qDot: { width: 4, height: 4, borderRadius: 2, backgroundColor: colors.online },
  qText: { ...mono, fontSize: 9, lineHeight: 12, color: colors.onDarkMuted, flexShrink: 1 },
  title: { fontSize: 15, fontWeight: '700', color: colors.onDark, lineHeight: 20 },
  metaRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4, gap: spacing.sm },
  date: { ...mono, fontSize: 11, color: colors.onDarkMuted },
  locTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 1,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.hairlineDark,
  },
  locText: { fontSize: 10, color: colors.onDarkMuted, flexShrink: 1 },
  loading: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.glassDark,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  loadingPct: { ...mono, fontSize: 20, fontWeight: '700', color: colors.onDark },
  loadingText: { fontSize: 12, color: colors.onDark },
  loadingTrack: {
    width: '80%',
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    backgroundColor: colors.hairlineDark,
  },
  loadingFill: { height: '100%', backgroundColor: colors.amber },
  loadingHint: { fontSize: 11, color: colors.onDarkMuted },
});
