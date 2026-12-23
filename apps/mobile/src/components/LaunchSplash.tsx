/**
 * Animated launch splash: the 3-plane spatial K assembles by flying each plane in along its own
 * isometric long axis (pillar 90°, wing +30°, floor -30°), then the wordmark and tagline rise in.
 *
 * - Sits on the same solid paper color as the native splash (app.json), so the hand-off from the
 *   native launch window has no flash.
 * - Every animation uses the native driver (opacity / transform only).
 * - Exits once BOTH `ready` is true and the entrance has finished; a tap skips ahead once `ready`.
 * - Reduce Motion: the assembled mark fades in over 260 ms and exits as soon as `ready` (>= 600 ms).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Platform, Pressable, StyleSheet, useWindowDimensions } from 'react-native';
import Svg, { Defs, Path, RadialGradient, Rect, Stop } from 'react-native-svg';

import { colors } from '../theme/tokens';

type LaunchSplashProps = {
  ready: boolean;
  onFinished: () => void;
};

type MotionMode = 'pending' | 'full' | 'reduced';

const EASE = Easing.bezier(0.16, 1, 0.3, 1);

const PLANE_MS = 1080;
const PLANE_FADE_MS = 380;
const SETTLE_DELAY_MS = 1120;
const SETTLE_MS = 680;
const WORDMARK_DELAY_MS = 1000;
const TAGLINE_DELAY_MS = 1320;
const TEXT_MS = 920;
const GLOW_MS = 900;
/** Tagline settles at 2240 ms; hold ~200 ms more so it breathes before the exit. */
const ENTRANCE_HOLD_MS = 2450;
const EXIT_MS = 320;
const REDUCED_FADE_MS = 260;
const REDUCED_MIN_MS = 600;
/** If the Reduce Motion query stalls, start the full entrance anyway. */
const MOTION_QUERY_TIMEOUT_MS = 200;

const MARK_SIZE = 136;
const MARK_SIZE_TABLET = 152;
const TABLET_MIN_WIDTH = 720;

type PlaneSpec = {
  key: string;
  d: string;
  fill: string;
  /** Start offset in dp at the 136 dp phone size (scaled with the mark on tablets). */
  fromX: number;
  fromY: number;
  delay: number;
};

const PLANES: readonly PlaneSpec[] = [
  {
    // Plane 1: left obsidian pillar, vertical (90°) long axis, drops in from above.
    key: 'pillar',
    d: 'M 246.00 305.53 A 8.00 8.00 0 0 1 250.00 298.60 L 388.00 218.93 A 8.00 8.00 0 0 1 400.00 225.86 L 400.00 798.14 A 8.00 8.00 0 0 1 388.00 805.07 L 250.00 725.40 A 8.00 8.00 0 0 1 246.00 718.47 Z',
    fill: colors.brandPillar,
    fromX: 0,
    fromY: -88,
    delay: 80,
  },
  {
    // Plane 2: upper warm stone wing, +30° (up-right) long axis.
    key: 'wing',
    d: 'M 426.00 419.85 A 8.00 8.00 0 0 1 430.00 412.92 L 766.00 218.93 A 8.00 8.00 0 0 1 778.00 225.86 L 778.00 370.90 A 8.00 8.00 0 0 1 774.00 377.83 L 438.00 571.82 A 8.00 8.00 0 0 1 426.00 564.89 Z',
    fill: colors.brandWing,
    fromX: 82,
    fromY: -47.34,
    delay: 260,
  },
  {
    // Plane 3: lower amber floor, -30° (down-right) long axis.
    key: 'floor',
    d: 'M 433.15 615.80 A 8.00 8.00 0 0 1 433.22 601.86 L 563.65 529.22 A 8.00 8.00 0 0 1 571.54 529.28 L 774.00 646.17 A 8.00 8.00 0 0 1 778.00 653.10 L 778.00 798.24 A 8.00 8.00 0 0 1 766.04 805.20 Z',
    fill: colors.brandFloor,
    fromX: 82,
    fromY: 47.34,
    delay: 440,
  },
];

const timing = (
  value: Animated.Value,
  toValue: number,
  duration: number,
  delay = 0,
  easing: (t: number) => number = EASE,
): Animated.CompositeAnimation => Animated.timing(value, { toValue, duration, delay, easing, useNativeDriver: true });

export function LaunchSplash({ ready, onFinished }: LaunchSplashProps): JSX.Element {
  const { width } = useWindowDimensions();
  const markSize = width >= TABLET_MIN_WIDTH ? MARK_SIZE_TABLET : MARK_SIZE;
  const travelScale = markSize / MARK_SIZE;

  const [motion, setMotion] = useState<MotionMode>('pending');
  const [entranceDone, setEntranceDone] = useState(false);
  const [exiting, setExiting] = useState(false);
  const exitingRef = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  // ---- animated values (all native-driven) ----------------------------------------------
  const rootOpacity = useRef(new Animated.Value(1)).current;
  const exitScale = useRef(new Animated.Value(1)).current;
  const contentOpacity = useRef(new Animated.Value(0)).current;
  const glowOpacity = useRef(new Animated.Value(0)).current;
  const settleScale = useRef(new Animated.Value(0.985)).current;
  const planeProgress = useRef(PLANES.map(() => new Animated.Value(0))).current;
  const planeOpacity = useRef(PLANES.map(() => new Animated.Value(0))).current;
  const wordmarkProgress = useRef(new Animated.Value(0)).current;
  const taglineProgress = useRef(new Animated.Value(0)).current;

  const contentScale = useMemo(() => Animated.multiply(settleScale, exitScale), [exitScale, settleScale]);
  const planeTransforms = useMemo(
    () =>
      PLANES.map((p, i) => [
        { translateX: planeProgress[i].interpolate({ inputRange: [0, 1], outputRange: [p.fromX * travelScale, 0] }) },
        { translateY: planeProgress[i].interpolate({ inputRange: [0, 1], outputRange: [p.fromY * travelScale, 0] }) },
      ]),
    [planeProgress, travelScale],
  );
  const wordmarkY = useMemo(() => wordmarkProgress.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }), [wordmarkProgress]);
  const taglineY = useMemo(() => taglineProgress.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }), [taglineProgress]);

  // ---- Reduce Motion query ----------------------------------------------------------------
  useEffect(() => {
    let settled = false;
    const decide = (mode: MotionMode): void => {
      if (settled) return;
      settled = true;
      setMotion(mode);
    };
    const fallback = setTimeout(() => decide('full'), MOTION_QUERY_TIMEOUT_MS);
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduced) => decide(reduced ? 'reduced' : 'full'))
      .catch(() => decide('full'));
    return () => {
      settled = true;
      clearTimeout(fallback);
    };
  }, []);

  // ---- entrance ---------------------------------------------------------------------------
  useEffect(() => {
    if (motion === 'pending') return undefined;

    let entrance: Animated.CompositeAnimation;
    let holdMs: number;
    if (motion === 'reduced') {
      // Assembled mark + text, one crisp fade.
      planeProgress.forEach((v) => v.setValue(1));
      planeOpacity.forEach((v) => v.setValue(1));
      settleScale.setValue(1);
      wordmarkProgress.setValue(1);
      taglineProgress.setValue(1);
      entrance = Animated.parallel([
        timing(contentOpacity, 1, REDUCED_FADE_MS, 0, Easing.out(Easing.quad)),
        timing(glowOpacity, 1, REDUCED_FADE_MS, 0, Easing.out(Easing.quad)),
      ]);
      holdMs = REDUCED_MIN_MS;
    } else {
      contentOpacity.setValue(1);
      entrance = Animated.parallel([
        timing(glowOpacity, 1, GLOW_MS, 0, Easing.out(Easing.quad)),
        ...PLANES.flatMap((p, i) => [
          timing(planeProgress[i], 1, PLANE_MS, p.delay),
          timing(planeOpacity[i], 1, PLANE_FADE_MS, p.delay, Easing.out(Easing.cubic)),
        ]),
        timing(settleScale, 1, SETTLE_MS, SETTLE_DELAY_MS),
        timing(wordmarkProgress, 1, TEXT_MS, WORDMARK_DELAY_MS),
        timing(taglineProgress, 1, TEXT_MS, TAGLINE_DELAY_MS),
      ]);
      holdMs = ENTRANCE_HOLD_MS;
    }

    entrance.start();
    const hold = setTimeout(() => setEntranceDone(true), holdMs);
    return () => clearTimeout(hold);
  }, [
    contentOpacity,
    glowOpacity,
    motion,
    planeOpacity,
    planeProgress,
    settleScale,
    taglineProgress,
    wordmarkProgress,
  ]);

  // ---- exit -------------------------------------------------------------------------------
  const exit = useCallback(() => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    setExiting(true);
    Animated.parallel([
      timing(rootOpacity, 0, EXIT_MS, 0, Easing.out(Easing.quad)),
      timing(exitScale, 1.02, EXIT_MS, 0, Easing.out(Easing.quad)),
    ]).start(() => onFinishedRef.current());
  }, [exitScale, rootOpacity]);

  useEffect(() => {
    if (ready && entranceDone) exit();
  }, [entranceDone, exit, ready]);

  const onPress = useCallback(() => {
    if (ready) exit();
  }, [exit, ready]);

  return (
    <Animated.View pointerEvents={exiting ? 'none' : 'auto'} style={[styles.root, { opacity: rootOpacity }]}>
      <Pressable
        style={styles.press}
        onPress={onPress}
        accessibilityRole="image"
        accessibilityLabel="KeepSpace，把此时此地，留给十年后的自己"
      >
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: glowOpacity }]}>
          <Svg width="100%" height="100%">
            <Defs>
              <RadialGradient id="ksSplashGlow" cx="50%" cy="46%" rx="62%" ry="44%" fx="50%" fy="46%">
                <Stop offset="0" stopColor={colors.splashGlow} stopOpacity={0.85} />
                <Stop offset="0.55" stopColor={colors.splashGlow} stopOpacity={0.28} />
                <Stop offset="1" stopColor={colors.paper} stopOpacity={0} />
              </RadialGradient>
            </Defs>
            <Rect x="0" y="0" width="100%" height="100%" fill="url(#ksSplashGlow)" />
          </Svg>
        </Animated.View>

        <Animated.View style={[styles.content, { opacity: contentOpacity, transform: [{ scale: contentScale }] }]}>
          <Animated.View style={{ width: markSize, height: markSize }}>
            {PLANES.map((p, i) => (
              <Animated.View
                key={p.key}
                style={[StyleSheet.absoluteFill, { opacity: planeOpacity[i], transform: planeTransforms[i] }]}
              >
                <Svg width={markSize} height={markSize} viewBox="0 0 1024 1024">
                  <Path d={p.d} fill={p.fill} />
                </Svg>
              </Animated.View>
            ))}
          </Animated.View>

          <Animated.Text
            style={[styles.wordmark, { opacity: wordmarkProgress, transform: [{ translateY: wordmarkY }] }]}
            allowFontScaling={false}
          >
            KeepSpace
          </Animated.Text>
          <Animated.Text
            style={[styles.tagline, { opacity: taglineProgress, transform: [{ translateY: taglineY }] }]}
            allowFontScaling={false}
          >
            把此时此地，留给十年后的自己
          </Animated.Text>
        </Animated.View>
      </Pressable>
    </Animated.View>
  );
}

const androidTight = Platform.OS === 'android' ? { includeFontPadding: false } : null;

const styles = StyleSheet.create({
  // Above the tab bar (elevation 8) but below ToastHost (1000), so boot warnings stay readable.
  root: { ...StyleSheet.absoluteFillObject, backgroundColor: colors.paper, zIndex: 500, elevation: 500 },
  press: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { alignItems: 'center' },
  wordmark: {
    marginTop: 20,
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '700',
    letterSpacing: 0.6,
    color: colors.ink,
    ...androidTight,
  },
  tagline: {
    marginTop: 8,
    fontSize: 13,
    lineHeight: 18,
    letterSpacing: 1.4,
    color: colors.stone,
    ...androidTight,
  },
});
