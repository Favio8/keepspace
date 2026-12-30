/**
 * Floating frosted-glass capsule tab bar (PRD §4.1-A).
 * Sits above the Android gesture / 3-button navigation bar via safe-area insets.
 * Entries: 相册 (Spaces) · prominent amber 拍摄 (Capture) · 设置 (Settings).
 * Slides away while the soft keyboard is visible (with adjustResize it would otherwise ride on
 * top of the keyboard and cover the focused input).
 */
import { Ionicons } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, radius, shadow, spacing } from '../theme/tokens';

export type TabKey = 'spaces' | 'node';

const BAR_HEIGHT = 64;
const CAPTURE_SIZE = 62;
const BAR_GAP = 12;
/** The capture button + its label rise above the capsule; scroll content must clear that too. */
const CAPTURE_PROTRUSION = 20;

/** Bottom padding a scroll view needs so its last row is not hidden behind the floating bar. */
export function useTabBarClearance(): number {
  const insets = useSafeAreaInsets();
  return Math.max(insets.bottom, spacing.sm) + BAR_GAP + BAR_HEIGHT + spacing.xl + CAPTURE_PROTRUSION;
}

/** True while the soft keyboard is on screen. */
export function useKeyboardVisible(): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, () => setVisible(true));
    const hide = Keyboard.addListener(hideEvt, () => setVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return visible;
}

export interface FloatingTabBarProps {
  active: TabKey;
  onChange: (tab: TabKey) => void;
  onCapture: () => void;
  /** Small amber dot on 相册 when uploads / jobs are in flight. */
  spacesBadge?: boolean;
  /** A settings badge only for problems needing attention. */
  nodeBadge?: boolean;
}

function TabButton({
  label,
  icon,
  iconActive,
  active,
  badge,
  onPress,
}: {
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  iconActive: keyof typeof Ionicons.glyphMap;
  active: boolean;
  badge?: boolean;
  onPress: () => void;
}): JSX.Element {
  return (
    <Pressable
      onPress={onPress}
      style={styles.tab}
      accessibilityRole="tab"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
      android_ripple={{ color: colors.inkSoft, borderless: true, radius: 36 }}
    >
      <View>
        <Ionicons name={active ? iconActive : icon} size={22} color={active ? colors.ink : colors.stoneLight} />
        {badge ? <View style={styles.badge} /> : null}
      </View>
      <Text style={[styles.tabLabel, active && styles.tabLabelActive]}>{label}</Text>
    </Pressable>
  );
}

export function FloatingTabBar({ active, onChange, onCapture, spacesBadge, nodeBadge }: FloatingTabBarProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardVisible();
  const press = useRef(new Animated.Value(1)).current;
  const hide = useRef(new Animated.Value(0)).current;
  const springTo = (v: number): void => {
    Animated.spring(press, { toValue: v, useNativeDriver: true, friction: 6, tension: 160 }).start();
  };

  useEffect(() => {
    Animated.timing(hide, {
      toValue: keyboard ? 1 : 0,
      duration: keyboard ? 140 : 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [hide, keyboard]);

  return (
    <Animated.View
      pointerEvents={keyboard ? 'none' : 'box-none'}
      style={[
        styles.wrap,
        {
          bottom: Math.max(insets.bottom, spacing.sm) + BAR_GAP,
          opacity: hide.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
          transform: [{ translateY: hide.interpolate({ inputRange: [0, 1], outputRange: [0, 24] }) }],
        },
      ]}
    >
      <View style={styles.halo}>
        <View style={styles.pill}>
          <BlurView intensity={40} tint="light" style={StyleSheet.absoluteFill} />
          <View style={[StyleSheet.absoluteFill, styles.glass]} />
          <TabButton
            label="相册"
            icon="images-outline"
            iconActive="images"
            active={active === 'spaces'}
            badge={spacesBadge}
            onPress={() => onChange('spaces')}
          />
          <View style={styles.centerSlot} />
          <TabButton
            label="设置"
            icon="settings-outline"
            iconActive="settings"
            active={active === 'node'}
            badge={nodeBadge}
            onPress={() => onChange('node')}
          />
        </View>
      </View>
      <Animated.View pointerEvents="box-none" style={[styles.captureWrap, { transform: [{ scale: press }] }]}>
        <Pressable
          onPress={onCapture}
          onPressIn={() => springTo(0.92)}
          onPressOut={() => springTo(1)}
          accessibilityRole="button"
          accessibilityLabel="拍摄新空间"
          style={styles.capture}
        >
          <View style={styles.captureRing}>
            <Ionicons name="videocam" size={24} color={colors.white} />
          </View>
        </Pressable>
        <Text style={styles.captureLabel}>拍摄</Text>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  /** Outer shadow host (the pill clips its blur with overflow: hidden, which would clip the shadow). */
  halo: {
    borderRadius: radius.pill,
    backgroundColor: colors.glassTab,
    ...shadow.tabBar,
  },
  pill: {
    width: 264,
    height: BAR_HEIGHT,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.glassLight,
  },
  glass: { backgroundColor: colors.glassTab },
  tab: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'center', gap: 2 },
  tabLabel: { fontSize: 11, lineHeight: 14, color: colors.stoneLight, fontWeight: '500' },
  tabLabelActive: { color: colors.ink, fontWeight: '700' },
  centerSlot: { width: CAPTURE_SIZE + spacing.lg },
  badge: {
    position: 'absolute',
    top: -1,
    right: -4,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.amber,
    borderWidth: 1.5,
    borderColor: colors.white,
  },
  captureWrap: {
    position: 'absolute',
    bottom: 6,
    alignItems: 'center',
  },
  capture: {
    width: CAPTURE_SIZE,
    height: CAPTURE_SIZE,
    borderRadius: CAPTURE_SIZE / 2,
    backgroundColor: colors.amber,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 4,
    borderColor: colors.paper,
    ...shadow.floating,
    shadowColor: colors.amber,
    shadowOpacity: 0.35,
  },
  captureRing: {
    width: CAPTURE_SIZE - 14,
    height: CAPTURE_SIZE - 14,
    borderRadius: (CAPTURE_SIZE - 14) / 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.hairlineDark,
  },
  captureLabel: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: colors.amber, marginTop: 2 },
});
