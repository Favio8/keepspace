/** Emergency recovery only. Normal recordings save immediately, without a metadata form. */
import { Ionicons } from '@expo/vector-icons';
import { shareAsync } from 'expo-sharing';
import { useRef, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CaptureSaveError, finishCameraTake, isStoredCapture, videoMimeType, type EnqueueParams } from '../services/captureStorage';
import { enqueueCapture } from '../services/uploadQueue';
import { colors, radius, spacing, type, TOUCH_MIN } from '../theme/tokens';

export interface CaptureResult {
  take: EnqueueParams;
  note: string;
}

interface Props {
  capture: CaptureResult;
  onQueued: (taskId?: string) => void;
  onExit: () => void;
}

export function PostCaptureModal({ capture, onQueued, onExit }: Props): JSX.Element {
  const { bottom, top } = useSafeAreaInsets();
  const [{ take, note }, setProblem] = useState(capture);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const durable = isStoredCapture(take.sourceUri);

  const retry = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      const task = await enqueueCapture(take);
      await finishCameraTake();
      onQueued(task.id);
    } catch (e) {
      setProblem({
        take: e instanceof CaptureSaveError ? e.take : take,
        note: e instanceof Error ? e.message : '请释放空间再试一次',
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const close = (): void => {
    if (busy.current) return;
    if (durable) {
      onExit();
      return;
    }
    Alert.alert('还没有保存到相册', '临时录像可能会被系统清除。请先导出，或腾出空间后重试。', [
      { text: '继续保存', style: 'cancel' },
      { text: '返回相册', style: 'destructive', onPress: onExit },
    ]);
  };

  return (
    <Modal transparent animationType="slide" statusBarTranslucent onRequestClose={close}>
      <View style={[styles.backdrop, { paddingTop: top + spacing.lg }]}>
        <View style={[styles.sheet, { paddingBottom: bottom + spacing.md }]}>
          <ScrollView contentContainerStyle={styles.body}>
            <Ionicons name="alert-circle-outline" size={32} color={colors.amber} />
            <Text style={type.title}>{durable ? '原片还没有加入相册' : '请先保住这段录像'}</Text>
            <Text style={type.body}>{note}</Text>
            <Pressable accessibilityRole="button" style={styles.primary} disabled={saving} onPress={() => void retry()}>
              <Text style={[type.label, { color: colors.onDark }]}>{saving ? '正在保存…' : '重试保存'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.secondary} disabled={saving} onPress={() => {
              void shareAsync(take.sourceUri, { mimeType: videoMimeType(take.sourceUri), dialogTitle: '导出原片' })
                .catch(() => setProblem({ take, note: '导出失败，请先释放存储空间再试' }));
            }}>
              <Text style={type.label}>立即导出原片</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.secondary} disabled={saving} onPress={close}>
              <Text style={type.caption}>返回相册</Text>
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.glassDark },
  sheet: {
    width: '100%', maxWidth: 560, maxHeight: '100%', alignSelf: 'center',
    backgroundColor: colors.paper, borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg,
  },
  body: { paddingHorizontal: spacing.xl, paddingTop: spacing.xl, gap: spacing.md },
  primary: {
    marginTop: spacing.md, backgroundColor: colors.ink, borderRadius: radius.pill,
    minHeight: 48, alignItems: 'center', justifyContent: 'center',
  },
  secondary: { minHeight: TOUCH_MIN, alignItems: 'center', justifyContent: 'center' },
});
