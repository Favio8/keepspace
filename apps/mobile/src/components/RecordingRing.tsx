/**
 * Circular record button with an SVG progress ring.
 * Ring = elapsed / maxSec, driven by one linear Animated timing for the whole take (smooth, no
 * per-tick React renders); the 30–60 s recommended band is drawn as a faint arc and the ring turns
 * calm green once inside it. The center morphs amber circle <-> red rounded square with a spring.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import Svg, { Circle, G } from 'react-native-svg';

import { colors } from '../theme/tokens';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

export interface RecordingRingProps {
  size?: number;
  /** 0..1 elapsed fraction of maxSec (owned and animated by the caller). */
  progress: Animated.Value;
  maxSec: number;
  recommended: [number, number];
  /** Elapsed time has reached the recommended band (ring turns green). */
  inIdeal: boolean;
  recording: boolean;
  disabled?: boolean;
  onPress: () => void;
}

export function RecordingRing({
  size = 92,
  progress,
  maxSec,
  recommended,
  inIdeal,
  recording,
  disabled,
  onPress,
}: RecordingRingProps): JSX.Element {
  const stroke = 5;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const bandStart = recommended[0] / maxSec;
  const bandLen = (recommended[1] - recommended[0]) / maxSec;
  const progressColor = inIdeal ? colors.online : colors.amber;

  const morph = useRef(new Animated.Value(recording ? 1 : 0)).current;
  const press = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    // Layout props (size / radius / color) cannot use the native driver; this is a one-off 300 ms spring.
    Animated.spring(morph, { toValue: recording ? 1 : 0, useNativeDriver: false, friction: 7, tension: 90 }).start();
  }, [morph, recording]);

  const dashOffset = useMemo(() => progress.interpolate({ inputRange: [0, 1], outputRange: [c, 0], extrapolate: 'clamp' }), [c, progress]);
  const inner = {
    width: morph.interpolate({ inputRange: [0, 1], outputRange: [size * 0.68, size * 0.32] }),
    height: morph.interpolate({ inputRange: [0, 1], outputRange: [size * 0.68, size * 0.32] }),
    borderRadius: morph.interpolate({ inputRange: [0, 1], outputRange: [size * 0.34, 6] }),
    backgroundColor: morph.interpolate({ inputRange: [0, 1], outputRange: [colors.amber, colors.error] }),
  };
  const pressTo = (v: number): void => {
    Animated.spring(press, { toValue: v, useNativeDriver: true, speed: 40, bounciness: v < 1 ? 0 : 8 }).start();
  };

  return (
    <Animated.View style={{ transform: [{ scale: press }], opacity: disabled ? 0.4 : 1 }}>
      <Pressable
        onPress={onPress}
        onPressIn={() => pressTo(0.94)}
        onPressOut={() => pressTo(1)}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={recording ? '停止录制' : '开始录制'}
        style={{ width: size, height: size }}
      >
        <Svg width={size} height={size}>
          <G rotation={-90} origin={`${size / 2}, ${size / 2}`}>
            <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.hairlineDark} strokeWidth={stroke} fill="none" />
            {recording ? (
              <>
                <Circle
                  cx={size / 2}
                  cy={size / 2}
                  r={r}
                  stroke={colors.onlineBand}
                  strokeOpacity={0.35}
                  strokeWidth={stroke}
                  fill="none"
                  strokeDasharray={`${c * bandLen} ${c}`}
                  strokeDashoffset={-c * bandStart}
                />
                <AnimatedCircle
                  cx={size / 2}
                  cy={size / 2}
                  r={r}
                  stroke={progressColor}
                  strokeWidth={stroke}
                  strokeLinecap="round"
                  fill="none"
                  strokeDasharray={`${c} ${c}`}
                  strokeDashoffset={dashOffset}
                />
              </>
            ) : (
              <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.onDark} strokeWidth={stroke} fill="none" />
            )}
          </G>
        </Svg>
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
          <Animated.View style={inner} />
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', justifyContent: 'center' },
});
