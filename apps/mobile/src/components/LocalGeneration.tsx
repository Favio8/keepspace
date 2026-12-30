import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { canGenerateHere, deviceStore, generateDeviceSpace, stopDeviceGeneration } from '../services/deviceReconstruction';
import { isStoredCapture } from '../services/captureStorage';
import { useStore } from '../state/store';
import { colors, mono, radius, spacing, type } from '../theme/tokens';
import type { UploadTask } from '../types/local';
import { ProgressBar } from './ProgressBar';

interface Props {
  task: UploadTask;
  onOpenSpace: (id: string) => void;
}

export function LocalGeneration({ task, onOpenSpace }: Props): JSX.Element | null {
  const { activeId, progress, stage, jobs } = useStore(deviceStore);
  const [error, setError] = useState('');
  if (!canGenerateHere || !isStoredCapture(task.fileUri)) return null;
  const job = jobs[task.id];
  const running = activeId === task.id;
  const ready = job?.state === 'ready';
  const retry = job?.state === 'failed' || job?.state === 'paused';
  const start = () => {
    setError('');
    void generateDeviceSpace(task.id).catch(e => setError(e instanceof Error ? e.message : '请稍后再试'));
  };
  if (running) return (
    <View style={styles.panel}>
      <View style={styles.row}>
        <Text style={type.label} accessibilityLiveRegion="polite">{stage}</Text>
        <Text style={styles.percent}>{Math.floor(progress * 100)}%</Text>
      </View>
      <ProgressBar value={progress * 100} />
      <View style={styles.row}>
        <Text style={[type.caption, styles.flex]}>正在本机生成。请暂时保持应用开启，原视频会保留。</Text>
        <Pressable onPress={() => stopDeviceGeneration(task.id)} accessibilityRole="button"
          accessibilityLabel="停止本机生成" style={styles.stop}><Text style={type.label}>停止</Text></Pressable>
      </View>
    </View>
  );
  return (
    <View style={styles.panel}>
      {!!(error || job?.detail) && <Text style={styles.note}>{error || job?.detail}</Text>}
      <Pressable accessibilityRole="button" onPress={ready ? () => onOpenSpace(job.spaceId) : start}
        disabled={!!activeId && !ready}
        style={({ pressed }) => [styles.primary, ((!!activeId && !ready) || pressed) && styles.dim]}>
        <Ionicons name={ready ? 'cube' : 'phone-portrait-outline'} size={18} color={colors.white} />
        <Text style={styles.primaryText}>{ready ? '打开 3D 空间' : activeId ? '另一段视频正在生成' :
          retry ? '重新在手机上生成' : '在手机上生成 3D 空间'}</Text>
      </Pressable>
      {ready && !activeId ? (
        <Pressable onPress={start} accessibilityRole="button" style={styles.stop}>
          <Text style={type.label}>另生成一版，保留当前空间</Text>
        </Pressable>
      ) : <Text style={type.caption}>无需电脑或网络。静止、有细节的场景更容易还原。</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm, paddingVertical: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md },
  flex: { flex: 1 },
  percent: { ...mono, fontSize: 13, color: colors.stone },
  stop: { minHeight: 48, paddingHorizontal: spacing.lg, justifyContent: 'center', alignItems: 'center' },
  note: { ...type.caption, fontSize: 13, lineHeight: 20, color: colors.stone },
  primary: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm,
    minHeight: 50, padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.ink,
  },
  primaryText: { ...type.label, color: colors.white, fontSize: 15, fontWeight: '700' },
  dim: { opacity: 0.55 },
});
