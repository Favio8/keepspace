/**
 * Deterministic progress visuals (PRD §2.3): no indeterminate spinners.
 *  - <ProgressBar>       : single animated fill (uploads, hashing)
 *  - <StagedProgressBar> : 4 weighted segments 整理 10% / 解析 30% / 生成 55% / 保存 5%
 *
 * The fill is a full-width bar slid in with `transform: translateX` on the native driver, so
 * progress ticks never trigger a JS layout pass (the track width is measured once via onLayout).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';

import { colors, mono, radius, spacing } from '../theme/tokens';
import type { JobState } from '../types/contracts';
import { STAGE_WEIGHTS, formatPercent, weightedProgress } from '../utils/format';

function clampPct(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
}

export interface ProgressBarProps {
  /** 0-100 */
  value: number;
  color?: string;
  trackColor?: string;
  height?: number;
}

export function ProgressBar({
  value,
  color = colors.amber,
  trackColor = colors.inkSoft,
  height = 6,
}: ProgressBarProps): JSX.Element {
  const anim = useRef(new Animated.Value(clampPct(value))).current;
  const [trackW, setTrackW] = useState(0);

  useEffect(() => {
    Animated.timing(anim, {
      toValue: clampPct(value),
      duration: 380,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [anim, value]);

  const translateX = useMemo(
    () => anim.interpolate({ inputRange: [0, 100], outputRange: [-trackW, 0], extrapolate: 'clamp' }),
    [anim, trackW],
  );

  const onLayout = (e: LayoutChangeEvent): void => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w !== trackW) setTrackW(w);
  };

  return (
    <View onLayout={onLayout} style={[styles.track, { height, borderRadius: height / 2, backgroundColor: trackColor }]}>
      {trackW > 0 ? (
        <Animated.View
          style={[
            styles.fill,
            { width: trackW, backgroundColor: color, borderRadius: height / 2, transform: [{ translateX }] },
          ]}
        />
      ) : null}
    </View>
  );
}

export interface StagedProgressBarProps {
  state: JobState;
  stageProgress: number;
  /** Worker-reported overall %, preferred when it agrees with the state machine bands. */
  progress?: number | null;
  showLabels?: boolean;
}

/** Overall % that always lies inside the locked band for `state` (QUEUED 0, EXTRACTING 0–10 ...). */
export function overallJobPercent(state: JobState, stageProgress: number, progress?: number | null): number {
  const computed = weightedProgress(state, stageProgress);
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return computed;
  let lo = 0;
  for (const s of STAGE_WEIGHTS) {
    if (s.state === state) return Math.max(lo, Math.min(lo + s.weight, progress));
    lo += s.weight;
  }
  return state === 'COMPLETED' ? 100 : computed;
}

export function StagedProgressBar({
  state,
  stageProgress,
  progress,
  showLabels = true,
}: StagedProgressBarProps): JSX.Element {
  const activeIndex = STAGE_WEIGHTS.findIndex((s) => s.state === state);
  const done = state === 'COMPLETED';
  const failed = state === 'FAILED' || state === 'CANCELLED';
  const overall = overallJobPercent(state, stageProgress, progress);
  let lo = 0;
  return (
    <View>
      <View style={styles.segments}>
        {STAGE_WEIGHTS.map((stage, i) => {
          const start = lo;
          lo += stage.weight;
          const fill = done ? 100 : clampPct(((overall - start) / stage.weight) * 100);
          const color = failed ? colors.stoneLight : done ? colors.online : colors.amber;
          return (
            <View key={stage.state} style={{ flex: stage.weight }}>
              <ProgressBar value={i <= activeIndex || done ? fill : 0} color={color} height={6} />
            </View>
          );
        })}
      </View>
      {showLabels ? (
        <View style={styles.labels}>
          {STAGE_WEIGHTS.map((stage, i) => {
            const active = i === activeIndex;
            const passed = done || (activeIndex >= 0 && i < activeIndex);
            return (
              // Equal cells: the 5% / 10% stages were too narrow for short labels on 360 dp phones.
              <View key={stage.state} style={styles.labelCell}>
                <Text numberOfLines={1} style={[styles.label, active && styles.labelActive, passed && styles.labelPassed]}>
                  {stage.label}
                </Text>
                <Text numberOfLines={1} style={[styles.weight, active && styles.labelActive]}>
                  {stage.weight}%
                </Text>
              </View>
            );
          })}
          <Text style={styles.overall}>{formatPercent(overall)}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { width: '100%', overflow: 'hidden' },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  segments: { flexDirection: 'row', gap: 3 },
  labels: { flexDirection: 'row', alignItems: 'flex-end', marginTop: spacing.sm, gap: 3 },
  labelCell: { flex: 1, minWidth: 0 },
  label: { fontSize: 11, lineHeight: 15, color: colors.stoneLight },
  labelActive: { color: colors.amber, fontWeight: '600' },
  labelPassed: { color: colors.stone },
  weight: { ...mono, fontSize: 10, color: colors.stoneLight },
  overall: {
    ...mono,
    fontSize: 13,
    fontWeight: '600',
    color: colors.ink,
    marginLeft: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.sm,
  },
});
