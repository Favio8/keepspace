/**
 * Circular record button with a native-driven progress ring (`useNativeDriver: true`).
 * Background track and the 30–60 s recommended band are drawn once as static SVG; the elapsed
 * arc uses two clipped semi-circle masks rotated on the UI thread, eliminating 60 fps JS-driven
 * SVG stroke updates while recording. The center morphs amber circle <-> red rounded square.
 */
import { useEffect, useMemo, useRef } from 'react';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import Svg, { Circle, G } from 'react-native-svg';

import { colors } from '../theme/tokens';

export interface RecordingRingProps {
  size?: number;
  /** 0..1 elapsed fraction of maxSec (owned and animated natively by the caller). */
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
  const half = size / 2;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const bandStart = recommended[0] / maxSec;
  const bandLen = (recommended[1] - recommended[0]) / maxSec;
  const progressColor = inIdeal ? colors.online : colors.amber;

  const morph = useRef(new Animated.Value(recording ? 1 : 0)).current;
  const press = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    // One-off 300 ms morph on start/stop only.
    Animated.spring(morph, { toValue: recording ? 1 : 0, useNativeDriver: false, friction: 7, tension: 90 }).start();
  }, [morph, recording]);

  // First 50% sweeps clockwise from 12 -> 6 o'clock in the right half-clip.
  const rightRotate = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 0.5, 1],
        outputRange: ['0deg', '180deg', '180deg'],
        extrapolate: 'clamp',
      }),
    [progress],
  );
  // Second 50% sweeps clockwise from 6 -> 12 o'clock in the left half-clip.
  const leftRotate = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 0.5, 1],
        outputRange: ['0deg', '0deg', '180deg'],
        extrapolate: 'clamp',
      }),
    [progress],
  );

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
          <G rotation={-90} origin={`${half}, ${half}`}>
            <Circle cx={half} cy={half} r={r} stroke={colors.hairlineDark} strokeWidth={stroke} fill="none" />
            {recording ? (
              <Circle
                cx={half}
                cy={half}
                r={r}
                stroke={colors.onlineBand}
                strokeOpacity={0.35}
                strokeWidth={stroke}
                fill="none"
                strokeDasharray={`${c * bandLen} ${c}`}
                strokeDashoffset={-c * bandStart}
              />
            ) : (
              <Circle cx={half} cy={half} r={r} stroke={colors.onDark} strokeWidth={stroke} fill="none" />
            )}
          </G>
        </Svg>

        {recording ? (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, { width: size, height: size }]}>
            {/* Right half (0..50%): holds a left-half ring rotated clockwise into view. */}
            <View style={{ position: 'absolute', top: 0, left: half, width: half, height: size, overflow: 'hidden' }}>
              <Animated.View
                style={{
                  position: 'absolute',
                  top: 0,
                  left: -half,
                  width: size,
                  height: size,
                  transform: [{ rotate: rightRotate }],
                }}
              >
                <View style={{ position: 'absolute', top: 0, left: 0, width: half, height: size, overflow: 'hidden' }}>
                  <View
                    style={{
                      width: size,
                      height: size,
                      borderRadius: half,
                      borderWidth: stroke,
                      borderColor: progressColor,
                    }}
                  />
                </View>
              </Animated.View>
            </View>
            {/* Left half (50..100%): holds a right-half ring rotated clockwise into view. */}
            <View style={{ position: 'absolute', top: 0, left: 0, width: half, height: size, overflow: 'hidden' }}>
              <Animated.View
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: size,
                  height: size,
                  transform: [{ rotate: leftRotate }],
                }}
              >
                <View style={{ position: 'absolute', top: 0, left: half, width: half, height: size, overflow: 'hidden' }}>
                  <View
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: -half,
                      width: size,
                      height: size,
                      borderRadius: half,
                      borderWidth: stroke,
                      borderColor: progressColor,
                    }}
                  />
                </View>
              </Animated.View>
            </View>
          </View>
        ) : null}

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
