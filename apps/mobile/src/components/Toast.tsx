/**
 * Warm Minimalist toast banners. Fire-and-forget from anywhere (`showToast(...)`), rendered by a
 * single <ToastHost /> mounted at the app root (above the 3D viewer overlay).
 * Offline is never an error here: use tone 'info' for "showing local cache" style feedback.
 */
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { createStore, useStore } from '../state/store';
import { colors, mono, radius, shadow, spacing } from '../theme/tokens';

export type ToastTone = 'info' | 'success' | 'warn' | 'error';

interface ToastItem {
  id: number;
  message: string;
  detail: string | null;
  tone: ToastTone;
  durationMs: number;
}

const toastStore = createStore<{ items: ToastItem[] }>({ items: [] });
let seq = 0;

export interface ToastOptions {
  tone?: ToastTone;
  /** Secondary monospace line (node name, engine, error code...). */
  detail?: string | null;
  durationMs?: number;
}

export function showToast(message: string, opts: ToastOptions = {}): void {
  seq += 1;
  const item: ToastItem = {
    id: seq,
    message,
    detail: opts.detail ?? null,
    tone: opts.tone ?? 'info',
    durationMs: opts.durationMs ?? (opts.tone === 'error' ? 4200 : 2600),
  };
  // Same message twice in a row (e.g. repeated ERR_NO_SURFACE_HIT taps) refreshes instead of stacking.
  toastStore.set((prev) => ({
    items: [...prev.items.filter((t) => t.message !== message), item].slice(-3),
  }));
}

function dismiss(id: number): void {
  toastStore.set((prev) => ({ items: prev.items.filter((t) => t.id !== id) }));
}

const TONE: Record<ToastTone, { color: string; icon: keyof typeof Ionicons.glyphMap }> = {
  info: { color: colors.stone, icon: 'information-circle' },
  success: { color: colors.online, icon: 'checkmark-circle' },
  warn: { color: colors.warn, icon: 'alert-circle' },
  error: { color: colors.error, icon: 'close-circle' },
};

function Banner({ item }: { item: ToastItem }): JSX.Element {
  const anim = useRef(new Animated.Value(0)).current;
  const press = useRef(new Animated.Value(1)).current;
  const leaving = useRef(false);

  const leave = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    Animated.timing(anim, { toValue: 0, duration: 200, useNativeDriver: true }).start(() => dismiss(item.id));
  }, [anim, item.id]);

  useEffect(() => {
    Animated.spring(anim, { toValue: 1, useNativeDriver: true, friction: 9, tension: 80 }).start();
    const timer = setTimeout(leave, item.durationMs);
    return () => clearTimeout(timer);
  }, [anim, item.durationMs, leave]);

  const tone = TONE[item.tone];
  return (
    <Animated.View
      style={[
        styles.banner,
        {
          opacity: anim,
          transform: [
            { translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-16, 0] }) },
            { scale: press },
          ],
        },
      ]}
    >
      <Pressable
        style={styles.bannerInner}
        onPress={leave}
        onPressIn={() => Animated.spring(press, { toValue: 0.98, useNativeDriver: true, speed: 40, bounciness: 0 }).start()}
        onPressOut={() => Animated.spring(press, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 4 }).start()}
        accessibilityRole="alert"
        accessibilityHint="轻点关闭"
      >
        <View style={[styles.accent, { backgroundColor: tone.color }]} />
        <Ionicons name={tone.icon} size={18} color={tone.color} />
        <View style={styles.texts}>
          <Text style={styles.message} numberOfLines={3}>
            {item.message}
          </Text>
          {item.detail ? (
            <Text style={styles.detail} numberOfLines={2}>
              {item.detail}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </Animated.View>
  );
}

export function ToastHost(): JSX.Element {
  const { items } = useStore(toastStore);
  const insets = useSafeAreaInsets();
  return (
    <View pointerEvents="box-none" style={[styles.host, { top: insets.top + spacing.sm }]}>
      {items.map((item) => (
        <Banner key={item.id} item={item} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: spacing.lg,
    right: spacing.lg,
    zIndex: 1000,
    elevation: 1000,
    gap: spacing.sm,
  },
  banner: {
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    ...shadow.floating,
  },
  bannerInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingRight: spacing.lg,
    paddingLeft: spacing.lg,
    overflow: 'hidden',
    borderRadius: radius.md,
  },
  accent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3 },
  texts: { flex: 1 },
  message: { fontSize: 14, fontWeight: '600', color: colors.ink },
  detail: { ...mono, fontSize: 12, color: colors.stone, marginTop: 2 },
});
