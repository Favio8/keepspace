/** Phone originals stay together across node switches, reconstruction failures and offline use. */
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList, Image, InteractionManager, Pressable, StyleSheet, Text, useWindowDimensions, View,
} from 'react-native';

import { isStoredCapture } from '../services/captureStorage';
import { captureThumbnail, deviceStore } from '../services/deviceReconstruction';
import { useStore } from '../state/store';
import { colors, mono, radius, spacing, type } from '../theme/tokens';
import type { UploadTask } from '../types/local';
import { formatBytesCompact, formatDate, formatSeconds } from '../utils/format';

interface CaptureShelfProps {
  tasks: UploadTask[];
  onOpenCapture: (id: string) => void;
}

const GAP = spacing.md;
const Divider = () => <View style={{ width: GAP }} />;

// Keep the list cheap, including during a fast fling across many recordings. Only visible cells
// queue work, retired cells skip it, and native video decoders are never opened in parallel here.
let pendingImages = Promise.resolve();

function Thumbnail({ task, width, height }: { task: UploadTask; width: number; height: number }): JSX.Element {
  const [uri, setUri] = useState<string | null>(null);
  const ref = useRef(task);
  ref.current = task;
  useEffect(() => {
    let active = true;
    setUri(null);
    const afterAnimation = InteractionManager.runAfterInteractions(() => {
      pendingImages = pendingImages.then(async () => {
        if (!active) return;
        const src = await captureThumbnail(ref.current);
        if (active) setUri(src);
      }).catch(() => undefined);
    });
    return () => { active = false; afterAnimation.cancel(); };
  }, [task.id, task.fileUri, task.totalSize]);

  return (
    <View style={[styles.image, { width, height }]}>
      {uri ? <Image source={{ uri }} resizeMode="cover" style={StyleSheet.absoluteFill} onError={() => setUri(null)} /> :
        <LinearGradient colors={[colors.placeholderDeep, colors.stoneLight]} style={StyleSheet.absoluteFill} />}
      <LinearGradient colors={[colors.scrimClear, colors.scrim]} locations={[0.38, 1]}
        style={StyleSheet.absoluteFill} pointerEvents="none" />
      <View style={styles.play}>
        <Ionicons name="play" size={12} color={colors.white} />
      </View>
      <Text style={styles.duration} numberOfLines={1}>
        {task.durationSec > 0 ? formatSeconds(task.durationSec) : formatBytesCompact(task.totalSize)}
      </Text>
    </View>
  );
}

interface CardProps {
  task: UploadTask;
  width: number;
  single?: boolean;
  onOpen: (id: string) => void;
}

const OriginalCard = memo(function OriginalCard({ task, width, single, onOpen }: CardProps): JSX.Element {
  const state = useStore(deviceStore, s => s.activeId === task.id ? 'running' : s.jobs[task.id]?.state);
  const transient = !isStoredCapture(task.fileUri);
  const status = transient ? '请先导出' : state === 'running' ? '生成中' : state === 'ready' ? '已生成' :
    state === 'paused' ? '可继续' : state === 'failed' ? '可重试' : '';
  const detail = status || task.location?.name || formatBytesCompact(task.totalSize);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={'打开原片，' + task.title + '，' + formatDate(task.capturedAt) + '，' + detail}
      accessibilityHint="回看、生成空间或导出原视频"
      onPress={() => onOpen(task.id)}
      style={({ pressed }) => [styles.card, single ? styles.single : { width }, pressed && styles.pressed]}
    >
      <Thumbnail task={task} width={width} height={Math.round(width * 0.6)} />
      <View style={single ? styles.singleInfo : styles.info}>
        <Text style={styles.name} numberOfLines={single ? 2 : 1} ellipsizeMode="tail">{task.title}</Text>
        <Text style={[styles.detail, transient && { color: colors.error }]} numberOfLines={1}>
          {formatDate(task.capturedAt)} · {detail}
        </Text>
      </View>
      {single && <Ionicons name="chevron-forward" size={16} color={colors.stoneLight} />}
    </Pressable>
  );
});

export const CaptureShelf = memo(function CaptureShelf({ tasks, onOpenCapture }: CaptureShelfProps): JSX.Element | null {
  const { width, height } = useWindowDimensions();
  const newestFirst = useMemo(() => [...tasks].sort((a, b) =>
    (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0) ||
    (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)), [tasks]);
  if (!newestFirst.length) return null;
  const compact = height < 600;
  const cardWidth = Math.min(compact ? 146 : 194, Math.max(136, Math.floor(width * 0.413)));
  return (
    <View style={[styles.section, compact && { marginBottom: spacing.lg }]}>
      <View style={styles.header}>
        <Text style={styles.label} accessibilityRole="header">本机原片</Text>
        <Text style={styles.count}>{newestFirst.length}</Text>
      </View>
      {newestFirst.length === 1 ? (
        <OriginalCard task={newestFirst[0]} width={width < 360 || compact ? 100 : 126} onOpen={onOpenCapture} single />
      ) : (
        <FlatList<UploadTask>
          horizontal
          data={newestFirst}
          keyExtractor={task => task.id}
          ItemSeparatorComponent={Divider}
          showsHorizontalScrollIndicator={false}
          initialNumToRender={4}
          maxToRenderPerBatch={3}
          windowSize={3}
          keyboardShouldPersistTaps="handled"
          getItemLayout={(_, i) => ({ length: cardWidth, offset: i * (cardWidth + GAP), index: i })}
          renderItem={({ item }) => <OriginalCard task={item} width={cardWidth} onOpen={onOpenCapture} />}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  section: { width: '100%', marginBottom: spacing.xl, gap: spacing.md },
  header: { flexDirection: 'row', gap: spacing.sm, alignItems: 'baseline' },
  label: { ...type.label, fontWeight: '700', letterSpacing: 0.4 },
  count: { ...type.caption, color: colors.stone },
  card: { gap: spacing.sm },
  single: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.md, backgroundColor: colors.card,
    padding: spacing.sm, paddingRight: spacing.md, borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, maxWidth: 620,
  },
  pressed: { opacity: 0.8, transform: [{ scale: 0.98 }] },
  image: { justifyContent: 'center', alignItems: 'center', borderRadius: radius.md, overflow: 'hidden', backgroundColor: colors.placeholder },
  play: {
    position: 'absolute', bottom: spacing.sm, left: spacing.sm, width: 22, height: 22, borderRadius: radius.pill,
    backgroundColor: colors.glassDark, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.hairlineDark,
    justifyContent: 'center', alignItems: 'center', paddingLeft: 1,
  },
  duration: { ...mono, position: 'absolute', right: spacing.sm, bottom: 10, color: colors.white, fontSize: 11, fontWeight: '600' },
  info: { gap: 2 },
  singleInfo: { flex: 1, minWidth: 0, gap: spacing.xs },
  name: { ...type.label, fontSize: 14, lineHeight: 19 },
  detail: { ...type.caption, fontSize: 11 },
});
