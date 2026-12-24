/**
 * Live node status: breathing dot (green online / amber checking / stone offline) + concise label
 * (已连接 / 连接中 / 离线 / 未配对, never the raw hostname) + optional subtle "演示" pill.
 */
import { useEffect, useRef } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { colors, radius, spacing } from '../theme/tokens';
import type { EndpointKind } from '../types/contracts';
import type { NodeConnection } from '../types/local';

const LABEL: Record<NodeConnection, string> = {
  online: '已连接',
  checking: '连接中',
  offline: '离线',
  unpaired: '未配对',
};

function dotColor(c: NodeConnection): string {
  if (c === 'online') return colors.online;
  if (c === 'checking') return colors.warn;
  return colors.stoneLight;
}

export function BreathingDot({ color, active, size = 8 }: { color: string; active: boolean; size?: number }): JSX.Element {
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!active) {
      pulse.stopAnimation();
      pulse.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1300, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: 0, useNativeDriver: true }),
        Animated.delay(500),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, pulse]);
  const halo = size * 2.4;
  return (
    <View style={{ width: halo, height: halo, alignItems: 'center', justifyContent: 'center' }}>
      {active ? (
        <Animated.View
          style={{
            position: 'absolute',
            width: halo,
            height: halo,
            borderRadius: halo / 2,
            backgroundColor: color,
            opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.45, 0] }),
            transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.4, 1] }) }],
          }}
        />
      ) : null}
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
    </View>
  );
}

export interface NodeStatusBadgeProps {
  connection: NodeConnection;
  activeKind?: EndpointKind | null;
  mockMode: boolean;
  nodeName?: string | null;
  onPress?: () => void;
  /** Extra container style (e.g. a narrower maxWidth on 360 dp phones). */
  style?: StyleProp<ViewStyle>;
}

export function NodeStatusBadge({
  connection,
  activeKind,
  mockMode,
  nodeName,
  onPress,
  style,
}: NodeStatusBadgeProps): JSX.Element {
  // Concise consumer label: never the raw computer hostname or backend protocol jargon.
  const isRemote = activeKind === 'tailscale' || activeKind === 'tunnel' || activeKind === 'custom';
  const label = connection === 'online' && isRemote ? '远程已连' : LABEL[connection];
  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={`电脑状态：${label}${connection === 'online' && nodeName ? `，${nodeName}` : ''}`}
      style={({ pressed }) => [styles.badge, style, pressed && { opacity: 0.7 }]}
    >
      <BreathingDot color={dotColor(connection)} active={connection === 'online' || connection === 'checking'} />
      <Text style={[styles.label, connection === 'online' && { color: colors.ink }]} numberOfLines={1}>
        {label}
      </Text>
      {mockMode && connection === 'online' ? (
        <View style={styles.mock}>
          <Text style={styles.mockText}>演示</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: spacing.xs,
    paddingRight: spacing.md,
    height: 32,
    borderRadius: radius.pill,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    maxWidth: 190,
    flexShrink: 1,
    minWidth: 0,
  },
  label: { fontSize: 12, fontWeight: '600', color: colors.stone, flexShrink: 1 },
  mock: {
    marginLeft: spacing.sm,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.sm,
    backgroundColor: colors.amberSoft,
  },
  mockText: { fontSize: 10, fontWeight: '700', color: colors.amber },
});
