/** One local original. Playback, editing and sharing never require a computer. */
import { Ionicons } from '@expo/vector-icons';
import { Video, ResizeMode } from 'expo-av';
import { shareAsync } from 'expo-sharing';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator, Alert, AppState, KeyboardAvoidingView, Modal, Platform, Pressable,
  ScrollView, StyleSheet, Switch, Text, TextInput, useWindowDimensions, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { currentCapturePosition } from '../services/captureLocation';
import { captureLimit, isStoredCapture, videoMimeType } from '../services/captureStorage';
import { checkNode, nodeStore } from '../services/nodeService';
import {
  availableEngines, cancelTask, editCapture, isTransferring, pauseTask, REMOTE_HOLD,
  removeTask, retryStoreCapture, submitCapture, uploadStore, type CaptureEdit, type RealEngine,
} from '../services/uploadQueue';
import { useStore } from '../state/store';
import { colors, mono, radius, spacing, TOUCH_MIN, type } from '../theme/tokens';
import { MANIFEST_LIMITS, UPLOAD_LIMITS, type CapturePreset } from '../types/contracts';
import type { UploadTask } from '../types/local';
import { formatBytes, formatDateTime, formatSeconds } from '../utils/format';
import { readVideoMetadata } from '../utils/videoMetadata';
import { showToast } from './Toast';

export interface CaptureDetailProps {
  taskId: string | null;
  onClose: () => void;
  onPair?: () => void;
  renderLocalAction?: (task: UploadTask) => ReactNode;
  canRemove?: boolean;
}

type IconName = keyof typeof Ionicons.glyphMap;
type ButtonProps = {
  icon: IconName;
  label: string;
  onPress: () => void;
  kind?: 'primary' | 'normal' | 'plain' | 'danger';
  disabled?: boolean;
};

function Action({ icon, label, onPress, kind = 'normal', disabled }: ButtonProps): JSX.Element {
  const color = kind === 'primary' ? colors.onDark : kind === 'danger' ? colors.error : colors.ink;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [
        styles.action, kind === 'primary' && styles.solid, kind === 'normal' && styles.soft,
        (pressed || disabled) && styles.dim,
      ]}>
      <Ionicons name={icon} size={18} color={color} />
      <Text style={[type.label, { color, flexShrink: 1 }]}>{label}</Text>
    </Pressable>
  );
}

function fields(t: UploadTask): CaptureEdit {
  return { title: t.title, location: t.location, extractAudio: t.extractAudio, preset: t.preset };
}

const PRESETS: Array<[CapturePreset, string]> = [['fast', '快速'], ['balanced', '均衡'], ['high', '高画质']];
const errorText = (e: unknown): string => e instanceof Error ? e.message : '操作未完成，请稍后重试';

export function CaptureDetail({ taskId, ...props }: CaptureDetailProps): JSX.Element | null {
  const task = useStore(uploadStore, s => taskId && s.tasks.find(t => t.id === taskId));
  return task ? <Original key={task.id} task={task} {...props} /> : null;
}

function Original({ task, onClose, onPair, renderLocalAction, canRemove = true }:
  Omit<CaptureDetailProps, 'taskId'> & { task: UploadTask }): JSX.Element {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const video = useRef<Video>(null);
  const node = useStore(nodeStore, s => ({
    online: s.connection === 'online', id: s.creds?.nodeId, pairing: s.pairing, name: s.creds?.nodeName,
  }));
  const [draft, setDraft] = useState<CaptureEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [retryNew, setRetryNew] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [videoError, setVideoError] = useState(false);
  const [hasAudio, setHasAudio] = useState<boolean | undefined>();
  const action = useRef(false);
  const alive = useRef(true);

  const stored = isStoredCapture(task.fileUri);
  const limit = captureLimit(task);
  const inProgress = isTransferring(task);
  const held = task.status === 'paused' && task.error === REMOTE_HOLD;
  const canEdit = !inProgress && (!task.uploadId || !!task.jobId);
  const canCancel = (task.status === 'paused' || task.status === 'failed') && !!task.nodeId && !task.jobId;
  const other = !!node.id && !!(task.nodeId || task.jobId) && node.id !== task.nodeId;
  const known = node.online ? availableEngines(node.pairing, node.id) : [];
  const hasReceipt = !!(task.spaceId && task.jobId && !other);
  const waiting = hasReceipt && task.status === 'completed';
  const isShort = task.durationSec > 0 && task.durationSec < UPLOAD_LIMITS.minRecommendedDurationSec;
  const peer = node.pairing?.node_name || node.name || '已配对的电脑';

  useEffect(() => {
    alive.current = true;
    const sub = AppState.addEventListener('change', state => {
      if (state !== 'active') void video.current?.pauseAsync().catch(() => undefined);
    });
    return () => { alive.current = false; sub.remove(); };
  }, []);

  useEffect(() => {
    let disposed = false;
    setVideoError(false);
    setHasAudio(undefined);
    void readVideoMetadata(task.fileUri, task.totalSize).then(meta => {
      if (!disposed) setHasAudio(meta.hasAudio);
    });
    return () => { disposed = true; };
  }, [task.fileUri, task.totalSize]);

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (action.current || !alive.current) return;
    action.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await fn();
    } catch (error) {
      if (alive.current) setProblem(errorText(error));
    } finally {
      action.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const close = (): void => {
    if (action.current) return;
    setProblem(null);
    if (!draft) { onClose(); return; }
    void run(async () => {
      await editCapture(task.id, draft);
      setDraft(null);
    });
  };

  const locate = (): void => {
    void run(async () => {
      const position = await currentCapturePosition();
      setDraft(prev => prev && { ...prev, location: { name: prev.location?.name ?? null, ...position } });
    });
  };

  const share = (): void => {
    void run(async () => {
      await video.current?.pauseAsync().catch(() => undefined);
      await shareAsync(task.fileUri, { mimeType: videoMimeType(task.filename), dialogTitle: '导出手机原片' });
    });
  };

  const confirmRemove = (): void => {
    Alert.alert('删除这台手机上的原片？', '如没有独立备份，你将无法找回这段录像。已生成的空间和电脑上的副本不会被删除。', [
      { text: '保留', style: 'cancel' },
      { text: '删除手机原片', style: 'destructive', onPress: () => void run(async () => {
        await video.current?.unloadAsync().catch(() => undefined);
        await removeTask(task.id);
        onClose();
        showToast('已从这台手机移除原片');
      }) },
    ]);
  };

  const generate = (engine: RealEngine, newSpace = false): void => {
    const nodeId = node.id;
    if (!nodeId) return;
    const cloud = engine === 'gsplat';
    const sendOriginal = !hasReceipt || newSpace;
    const proceed = () => void run(async () => {
      await video.current?.pauseAsync().catch(() => undefined);
      try {
        await submitCapture(task.id, {
          engine, nodeId, cloudConfirmed: cloud, replaceNode: other, newSpace, allowRemote: held,
        });
      } catch (error) {
        if (hasReceipt) setRetryNew(true);
        throw error;
      }
      onClose();
      showToast(sendOriginal ? '已加入上传队列' : '已请求重新生成', {
        detail: '手机原片会继续保留', tone: 'success',
      });
    });
    const notices: string[] = [];
    if (other) notices.push('这段录像曾与另一台电脑关联。此次将传给「' + peer + '」并创建新空间。');
    else if (newSpace) notices.push('将重新发送完整原片到「' + peer + '」，并单独创建新空间。');
    else if (task.uploadId && !task.jobId && task.engine !== engine) notices.push('切换生成方式后需要重新上传，原有分片不会立即从电脑移除。');
    if (held && sendOriginal) notices.push('将使用当前网络上传，可能产生流量费用。');
    if (cloud) notices.push('电脑将把抽帧图片和稀疏点云发给 Colab，可能产生算力费用。');
    if (notices.length === 0) { proceed(); return; }
    Alert.alert(cloud ? '使用云端 GPU 生成？' : '确认发送原片？', notices.join('\n\n'), [
      { text: '取消', style: 'cancel' },
      { text: cloud ? '确认使用云端' : '继续', onPress: proceed },
    ]);
  };

  return (
    <Modal visible animationType="slide" statusBarTranslucent onRequestClose={close}
      supportedOrientations={['portrait', 'landscape', 'landscape-left', 'landscape-right']}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={[styles.page, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}>
        <View style={styles.bar}>
          <Action icon="chevron-back" label={draft ? '取消' : '相册'} kind="plain" disabled={busy}
            onPress={() => { if (draft) { setDraft(null); setProblem(null); } else close(); }} />
          <Text style={type.label}>{draft ? '编辑原片' : '手机原片'}</Text>
          {draft ? <Action icon="checkmark" label="保存" onPress={close} kind="plain" disabled={busy} /> :
            <Action icon="share-outline" label="导出" kind="plain" onPress={share} disabled={busy} />}
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
          contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + spacing.xl }]}>
          <View style={styles.body}>
            {!draft && (
              <View style={[styles.video, { height: Math.min(390, Math.max(160, height * 0.37), width * 0.94) }]}>
                {videoError ? (
                  <View style={styles.noVideo}>
                    <Ionicons name="videocam-off-outline" color={colors.onDark} size={26} />
                    <Text style={[type.caption, { color: colors.onDark }]}>暂时无法播放，可先导出原片</Text>
                  </View>
                ) : (
                  <Video key={task.fileUri} ref={video} style={StyleSheet.absoluteFill} source={{ uri: task.fileUri }}
                    resizeMode={ResizeMode.CONTAIN} useNativeControls onError={() => setVideoError(true)} />
                )}
              </View>
            )}

            {draft ? (
              <View style={styles.form}>
                <Text style={type.label}>标题</Text>
                <TextInput value={draft.title} onChangeText={title => setDraft({ ...draft, title })}
                  maxLength={MANIFEST_LIMITS.titleMax} placeholder="给这段回忆起个名字" accessibilityLabel="原片标题"
                  placeholderTextColor={colors.stoneLight} style={styles.input} editable={!busy} />
                <Text style={type.label}>地点（可选）</Text>
                <TextInput value={draft.location?.name ?? ''} placeholder="例如，大学宿舍" accessibilityLabel="地点名称"
                  onChangeText={name => setDraft({ ...draft, location: { name, lat: draft.location?.lat ?? null, lng: draft.location?.lng ?? null } })}
                  maxLength={MANIFEST_LIMITS.locationNameMax} placeholderTextColor={colors.stoneLight} style={styles.input} editable={!busy} />
                {draft.location?.lat != null && draft.location.lng != null ? (
                  <View style={styles.row}>
                    <Text style={[styles.hint, { flex: 1 }]}>已附加坐标</Text>
                    <Action icon="close-circle-outline" label="清除坐标" disabled={busy} kind="plain"
                      onPress={() => setDraft({ ...draft, location: { name: draft.location?.name ?? null, lat: null, lng: null } })} />
                  </View>
                ) : (
                  <Action icon="navigate-outline" label="附加我现在的位置" disabled={busy} onPress={locate} />
                )}
                <View style={styles.row}>
                  <View style={styles.flex}>
                    <Text style={type.label}>提取环境声</Text>
                    <Text style={styles.hint}>{hasAudio === false ? '这段原片没有音轨' : '只影响空间回放，原视频的声音仍会保留'}</Text>
                  </View>
                  <Switch value={draft.extractAudio && hasAudio !== false} disabled={busy || hasAudio === false}
                    onValueChange={extractAudio => setDraft({ ...draft, extractAudio })}
                    trackColor={{ false: colors.border, true: colors.amberMuted }}
                    thumbColor={draft.extractAudio && hasAudio !== false ? colors.amber : colors.card}
                    accessibilityLabel="生成时提取环境声" />
                </View>
                <Text style={type.label}>生成画质</Text>
                <View style={styles.presets} accessibilityRole="radiogroup">
                  {PRESETS.map(([key, label]) => (
                    <Pressable key={key} accessibilityRole="radio" accessibilityState={{ selected: key === draft.preset }}
                      accessibilityLabel={label} disabled={busy} onPress={() => setDraft({ ...draft, preset: key })}
                      style={[styles.preset, key === draft.preset && styles.selected]}>
                      <Text style={[type.label, key === draft.preset && { color: colors.onDark }]}>{label}</Text>
                    </Pressable>
                  ))}
                </View>
                {!!task.jobId && <Text style={styles.hint}>原片编辑只保存在这台手机上。电脑重算沿用原空间信息，仅应用新画质。</Text>}
                <Action icon="checkmark" label="保存修改" kind="primary" onPress={close} disabled={busy} />
              </View>
            ) : (
              <>
                <View style={styles.row}>
                  <View style={styles.flex}>
                    <Text style={styles.title} numberOfLines={2}>{task.title}</Text>
                    <Text style={styles.meta}>{formatDateTime(task.capturedAt)}
                      {task.durationSec > 0 ? '  ·  ' + formatSeconds(task.durationSec) : ''}  ·  {formatBytes(task.totalSize)}
                    </Text>
                    {!!task.location?.name && <Text style={styles.hint}>{task.location.name}</Text>}
                  </View>
                  {canEdit && <Action icon="create-outline" label="编辑" kind="plain" disabled={busy}
                    onPress={() => { setProblem(null); setDraft(fields(task)); }} />}
                </View>
                {!stored ? (
                  <View style={styles.warning}>
                    <Text style={type.body}>原片还在临时目录，系统可能清除它。请立即导出或释放空间后重试。</Text>
                    <Action icon="save-outline" label="重试保存到手机" kind="primary" disabled={busy}
                      onPress={() => void run(() => retryStoreCapture(task.id))} />
                  </View>
                ) : (
                  <>
                    {(limit || isShort || task.error && ['archived', 'retained', 'failed'].includes(task.status)) && (
                      <Text style={styles.warningText}>{limit ||
                        (task.error && ['archived', 'retained', 'failed'].includes(task.status) ? task.error : '片段短于 10 秒，生成的空间可能不完整。')}</Text>
                    )}
                    {inProgress && (
                      <View style={styles.row}>
                        <Text style={[styles.hint, styles.flex]}>{task.status === 'completing' ? '正在确认电脑原片' : '正在等待或上传原片'}</Text>
                        {task.status !== 'completing' && <Action icon="pause" label="暂停上传" onPress={() => void run(() => pauseTask(task.id))} disabled={busy} />}
                      </View>
                    )}
                    {canCancel && <Action icon="close-circle-outline" label="取消上传并保留原片" disabled={busy}
                      onPress={() => Alert.alert('取消上传？', '将尝试清理电脑上的未完成分片，离线时由电脑到期清理。下次生成需要重新上传。', [
                        { text: '返回', style: 'cancel' },
                        { text: '取消上传', onPress: () => void run(() => cancelTask(task.id)) },
                      ])} />}
                    {!limit && renderLocalAction?.(task)}
                    {!limit && !inProgress && (
                      <View style={styles.remote}>
                        <Pressable style={styles.remoteHeader} accessibilityRole="button"
                          accessibilityState={{ expanded: remoteOpen }} onPress={() => setRemoteOpen(!remoteOpen)}>
                          <Ionicons name="desktop-outline" size={19} color={colors.ink} />
                          <View style={styles.flex}>
                            <Text style={type.label}>{waiting ? '等待电脑返回生成结果' : '用其他设备生成'}</Text>
                            <Text style={styles.hint} numberOfLines={2}>{other ? '已连接另一台电脑' : node.online ? peer : '需要时再连接电脑'}</Text>
                          </View>
                          <Ionicons name={remoteOpen ? 'chevron-up' : 'chevron-down'} size={17} color={colors.stone} />
                        </Pressable>
                        {remoteOpen && <View style={styles.remoteBody}>
                          {!node.id ? (
                            onPair && <Action icon="qr-code-outline" label="连接电脑" disabled={busy}
                              onPress={() => { onClose(); onPair(); }} />
                          ) : !node.online ? (
                            <Action icon="reload-outline" label="重新连接电脑" disabled={busy} onPress={() => void run(async () => {
                              await checkNode();
                              if (nodeStore.get().connection !== 'online') throw new Error('电脑暂时离线，仍可在手机上回看和导出');
                            })} />
                          ) : waiting ? (
                            <Text style={styles.hint}>原片已送到这台电脑，可在相册查看进度。等待期间也能播放和导出。</Text>
                          ) : !known.length ? (
                            <Text style={styles.hint}>电脑还没有可用的真实重建引擎。你的录像会留在手机上，不会进入演示模式。</Text>
                          ) : (
                            <>
                              <Text style={styles.hint}>{hasReceipt
                                ? '优先复用这台电脑已保存的原片。重算期间保留手机录像。'
                                : '选择生成方式会将完整视频发送到这台电脑，原片可能包含声音和拍摄位置。'}</Text>
                              {known.map(engine => <Action key={engine} icon={engine === 'gsplat' ? 'cloud-outline' : 'desktop-outline'}
                                label={engine === 'gsplat' ? '使用 Colab 云端 GPU' : hasReceipt ? '在电脑重新生成' : held ? '用当前网络上传并生成' : '发送到电脑并生成'}
                                onPress={() => generate(engine)} disabled={busy} />)}
                              {hasReceipt && retryNew && known.map(engine => <Action key={'new-' + engine} icon="duplicate-outline"
                                label={engine === 'gsplat' ? '另传一份，使用云端生成新空间' : '另传一份，在电脑生成新空间'}
                                onPress={() => generate(engine, true)} disabled={busy} />)}
                            </>
                          )}
                        </View>}
                      </View>
                    )}
                  </>
                )}
              </>
            )}
            {busy && <ActivityIndicator color={colors.amber} />}
            {problem && <Text accessibilityRole="alert" style={styles.error}>{problem}</Text>}
            {!draft && <>
              <Text style={styles.hint}>导出的是完整原视频，可能包含声音和拍摄位置。换机或卸载前请先备份。</Text>
              {!inProgress && canRemove && <Action icon="trash-outline" label="删除手机原片" kind="danger" onPress={confirmRemove} disabled={busy} />}
            </>}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  bar: {
    minHeight: 54, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  scroll: { alignItems: 'center', paddingHorizontal: spacing.lg, paddingTop: spacing.md },
  body: { width: '100%', maxWidth: 680, gap: spacing.lg },
  flex: { flex: 1, minWidth: 0 },
  video: { width: '100%', overflow: 'hidden', borderRadius: radius.md, backgroundColor: colors.viewport },
  noVideo: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', justifyContent: 'space-between' },
  title: { ...type.title, marginBottom: spacing.xs },
  meta: { ...type.caption, ...mono, fontSize: 11, color: colors.stone },
  hint: { ...type.caption, marginTop: 2, lineHeight: 18 },
  form: { width: '100%', gap: spacing.md, marginVertical: spacing.md },
  input: {
    ...type.body, backgroundColor: colors.card, minHeight: 48, borderRadius: radius.sm,
    paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.border,
  },
  presets: { flexDirection: 'row', backgroundColor: colors.placeholder, borderRadius: radius.md, padding: spacing.xs },
  preset: { flex: 1, minHeight: TOUCH_MIN, justifyContent: 'center', alignItems: 'center', borderRadius: radius.sm },
  selected: { backgroundColor: colors.ink },
  action: {
    minHeight: TOUCH_MIN, alignItems: 'center', justifyContent: 'center', flexDirection: 'row',
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: spacing.sm, borderRadius: radius.pill,
  },
  solid: { backgroundColor: colors.ink },
  soft: { backgroundColor: colors.placeholder },
  dim: { opacity: 0.55 },
  remote: { borderRadius: radius.md, backgroundColor: colors.card, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  remoteHeader: { flexDirection: 'row', alignItems: 'center', padding: spacing.lg, gap: spacing.md },
  remoteBody: { gap: spacing.sm, padding: spacing.lg, paddingTop: 0 },
  warning: { backgroundColor: colors.warnSoft, padding: spacing.md, gap: spacing.md, borderRadius: radius.md },
  warningText: { ...type.caption, color: colors.ink, backgroundColor: colors.warnSoft, padding: spacing.md, borderRadius: radius.sm },
  error: { ...type.body, color: colors.error, textAlign: 'center' },
});
