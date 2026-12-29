/**
 * "上传与生成队列": local resumable chunk uploads (pause / resume / retry / remove) and
 * remote Worker jobs (staged deterministic progress, ETA, cancel -> DELETE /api/jobs/{id}).
 * Card faces only use warm consumer wording; engine / preset / error code / live step & PSNR and
 * the Worker log tail sit behind a collapsed "查看详情" drawer. Failed jobs get a plain-language
 * headline, one concrete fixing tip and "重新拍摄 / 查看电脑 / 忽略" actions; dismissals persist
 * in SQLite. Unpaired phones get a direct "去配对" path instead of a misleading "waiting for network".
 */
import { shareAsync } from 'expo-sharing';
import { Ionicons } from '@expo/vector-icons';
import { memo, useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { checkNode, isOnline } from '../services/nodeService';
import { cancelJob } from '../services/syncService';
import {
  MANUAL_PAUSE,
  REMOTE_HOLD,
  pauseTask,
  removeTask,
  resumeTask,
  uploadNowRemote,
  uploadPercent,
  uploadStore,
  uploadedBytes,
} from '../services/uploadQueue';
import { createStore, useStore } from '../state/store';
import { getSetting, setSetting } from '../storage/database';
import { colors, mono, radius, shadow, spacing, TOUCH_MIN } from '../theme/tokens';
import { ACTIVE_JOB_STATES, type JobState, type JobStatus } from '../types/contracts';
import type { UploadTask, UploadTaskStatus } from '../types/local';
import { formatBytes, formatPercent, formatSeconds } from '../utils/format';
import { diagnoseFailure, formatTelemetry, parseTrainingTelemetry } from '../utils/jobDiagnostics';
import { ProgressBar, StagedProgressBar } from './ProgressBar';
import { showToast } from './Toast';

const UPLOAD_LABEL: Record<UploadTaskStatus, string> = {
  hashing: '准备上传',
  pending: '等待上传',
  uploading: '上传中',
  paused: '已暂停',
  completing: '正在保存',
  completed: '已归档 · 正在等待正式模型',
  retained: '手机原片已保留',
  failed: '上传失败',
  cancelled: '已取消',
};

/** Always the primary status label: the Worker's `stage_label` is engineering wording. */
const JOB_LABEL: Record<JobState, string> = {
  QUEUED: '排队等待中',
  EXTRACTING: '整理画面',
  SFM: '解析空间结构',
  TRAINING: '生成 3D 场景',
  EXPORTING: '打包保存',
  COMPLETED: '已完成',
  FAILED: '生成失败',
  CANCELLED: '已取消',
};

/** Quiet consumer subtitle for the job's quality preset (unknown / custom presets show nothing). */
const PRESET_LABEL: Record<string, string> = {
  fast: '快速画质',
  balanced: '标准画质',
  high: '超清画质',
};

function uploadColor(s: UploadTaskStatus): string {
  if (s === 'paused') return colors.warn;
  if (s === 'failed') return colors.error;
  if (s === 'cancelled') return colors.stoneLight;
  if (s === 'completed') return colors.online;
  return colors.amber;
}

function IconAction({
  icon,
  label,
  onPress,
  tone = 'default',
  disabled,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  onPress: () => void;
  tone?: 'default' | 'danger' | 'primary';
  disabled?: boolean;
}): JSX.Element {
  const color = disabled ? colors.stoneLight : tone === 'danger' ? colors.error : tone === 'primary' ? colors.amber : colors.ink;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.inkSoft, transform: [{ scale: 0.97 }] }]}
    >
      <Ionicons name={icon} size={15} color={color} />
      <Text style={[styles.actionText, { color }]}>{label}</Text>
    </Pressable>
  );
}

function UploadCard({
  task,
  online,
  paired,
  speedBps,
  onPair,
}: {
  task: UploadTask;
  online: boolean;
  paired: boolean;
  speedBps: number | null;
  onPair?: () => void;
}): JSX.Element {
  const pct = uploadPercent(task);
  const s = task.status;
  const manual = s === 'paused' && task.error === MANUAL_PAUSE;
  const remoteHold = s === 'paused' && task.error === REMOTE_HOLD;
  /** Waiting on the network (not a user pause, not remote Wi-Fi hold, not a failure). */
  const netPaused = s === 'paused' && !manual && !remoteHold;
  const waitingForPair = !paired && s !== 'failed' && s !== 'completed' && s !== 'retained' && !manual;
  const statusText = waitingForPair
    ? '尚未配对电脑 · 录像已安全保存在手机'
    : remoteHold
      ? '已保存在手机 · 回到家中 Wi-Fi 自动上传'
      : s === 'paused'
        ? manual
          ? '已暂停'
          : online
            ? '已暂停 · 即将续传'
            : '已暂停 · 等待网络'
        : UPLOAD_LABEL[s];
  const bytes = s === 'hashing' ? task.hashedBytes : uploadedBytes(task);
  const canPause = paired && (s === 'hashing' || s === 'pending' || s === 'uploading');
  const canResume = paired && (manual || (netPaused && online));
  const canReconnect = paired && netPaused && !online;
  const canRemoteUpload = paired && remoteHold;
  const canRetry = paired && s === 'failed' && task.totalSize <= 2 ** 31;

  const confirmRemove = (): void => {
    Alert.alert('移除上传任务？', '手机上的这段录像将被删除，已传到电脑的部分不受影响。', [
      { text: '保留', style: 'cancel' },
      { text: '移除', style: 'destructive', onPress: () => void removeTask(task.id) },
    ]);
  };

  const reconnect = (): void => {
    void checkNode().then(() => {
      if (isOnline()) {
        void resumeTask(task.id);
        showToast('已重新连上电脑', { tone: 'success', detail: '继续上传' });
      } else {
        showToast('仍未连上电脑', { detail: '请确认手机与电脑在同一 Wi-Fi，或 Tailscale 已连接' });
      }
    });
  };

  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <View style={[styles.iconBubble, { backgroundColor: colors.amberSoft }]}>
          <Ionicons name={waitingForPair ? 'phone-portrait-outline' : 'cloud-upload-outline'} size={16} color={colors.amber} />
        </View>
        <View style={styles.headText}>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {task.title}
          </Text>
          <Text
            style={[
              styles.status,
              { color: waitingForPair ? colors.stone : remoteHold ? colors.amber : uploadColor(s) },
            ]}
            numberOfLines={2}
          >
            {statusText}
          </Text>
        </View>
        <Text style={styles.pct}>{formatPercent(pct)}</Text>
      </View>
      <ProgressBar value={pct} color={remoteHold ? colors.amber : uploadColor(s)} />
      <View style={styles.metaRow}>
        <Text style={styles.metaMono}>
          {formatBytes(bytes)} / {formatBytes(task.totalSize)}
        </Text>
        {s === 'uploading' && speedBps !== null && speedBps > 0 ? (
          <Text style={styles.metaMono}>
            {(speedBps / (1024 * 1024)).toFixed(1)} MB/s · 剩余{' '}
            {formatSeconds(Math.max(0, task.totalSize - bytes) / speedBps)}
          </Text>
        ) : null}
      </View>
      {task.error && !manual && !remoteHold && !waitingForPair ? (
        <Text style={[styles.note, s === 'failed' && { color: colors.error }]} numberOfLines={2}>
          {task.error}
        </Text>
      ) : null}
      {s !== 'completed' ? (
        <View style={styles.actions}>
          {waitingForPair && onPair ? (
            <IconAction icon="qr-code-outline" label="去配对" tone="primary" onPress={onPair} />
          ) : null}
          {canPause ? <IconAction icon="pause" label="暂停" onPress={() => void pauseTask(task.id)} /> : null}
          {canRemoteUpload ? (
            <IconAction
              icon="cloud-upload-outline"
              label="立即远程上传"
              tone="primary"
              onPress={() => void uploadNowRemote(task.id)}
            />
          ) : null}
          {canReconnect ? <IconAction icon="refresh" label="重试连接" tone="primary" onPress={reconnect} /> : null}
          {canResume ? (
            <IconAction icon="play" label="继续" tone="primary" onPress={() => void resumeTask(task.id)} />
          ) : null}
          {(s === 'failed' || s === 'paused' || s === 'retained') && (
            <IconAction icon="share-outline" label="导出原片" tone="primary" onPress={() =>
              void shareAsync(task.fileUri, { mimeType: 'video/mp4' }).catch(() => showToast('导出失败', { tone: 'warn' }))} />
          )}
          {canRetry ? (
            <IconAction icon="refresh" label="重试" tone="primary" onPress={() => void resumeTask(task.id)} />
          ) : null}
          <View style={{ flex: 1 }} />
          {s !== 'completing' ? <IconAction icon="trash-outline" label="移除" tone="danger" onPress={confirmRemove} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function JobCard({
  job,
  online,
  onDismiss,
  onRecapture,
  onOpenNode,
}: {
  job: JobStatus;
  online: boolean;
  onDismiss?: () => void;
  onRecapture?: () => void;
  onOpenNode?: () => void;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = ACTIVE_JOB_STATES.includes(job.status);
  const failed = job.status === 'FAILED';
  const diagnosis = failed ? diagnoseFailure(job) : null;
  const telemetry = useMemo(
    () => (job.status === 'TRAINING' ? parseTrainingTelemetry(job.log_tail) : null),
    [job.status, job.log_tail],
  );
  const live = telemetry ? formatTelemetry(telemetry) : null;
  const presetLabel = PRESET_LABEL[job.preset] ?? null;
  // Raw Worker messages and log lines live only in the collapsed "查看详情" drawer.
  const logLines = failed && job.error_message ? [...job.log_tail, job.error_message] : job.log_tail;
  const techRows: Array<[string, string]> = [
    ['引擎', job.engine || '—'],
    ['预设', job.preset || '—'],
  ];
  if (job.stage_label) techRows.push(['阶段', job.stage_label]);
  if (failed && job.error_code) techRows.push(['错误码', job.error_code]);
  if (live) {
    techRows.push(['步数', live.steps]);
    if (live.psnr) techRows.push(['PSNR', live.psnr]);
  }

  const confirmCancel = (): void => {
    Alert.alert('取消生成？', '电脑将停止当前任务，原始视频仍会保留，可稍后重新生成。', [
      { text: '继续生成', style: 'cancel' },
      {
        text: '取消生成',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          cancelJob(job.job_id)
            .then(() => showToast('已取消生成', { tone: 'success', detail: '原始视频仍保留，可稍后重新生成' }))
            .catch((e: unknown) =>
              showToast('取消失败', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) }),
            )
            .finally(() => setBusy(false));
        },
      },
    ]);
  };

  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <View style={[styles.iconBubble, { backgroundColor: failed ? colors.errorSoft : colors.amberSoft }]}>
          <Ionicons
            name={failed ? 'alert-circle-outline' : 'cube-outline'}
            size={16}
            color={failed ? colors.error : colors.amber}
          />
        </View>
        <View style={styles.headText}>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {job.title}
          </Text>
          <Text style={[styles.status, { color: failed ? colors.error : colors.amber }]} numberOfLines={1}>
            {diagnosis ? diagnosis.headline : JOB_LABEL[job.status]}
            {presetLabel ? (
              <Text style={styles.engine}>
                {'  '}
                {presetLabel}
              </Text>
            ) : null}
          </Text>
        </View>
        {active && job.eta_sec != null && job.eta_sec > 0 ? (
          <View style={styles.eta}>
            <Text style={styles.etaLabel}>剩余</Text>
            <Text style={styles.etaValue}>{formatSeconds(job.eta_sec)}</Text>
          </View>
        ) : null}
      </View>

      {diagnosis ? (
        <View style={styles.diagnosis}>
          <Ionicons name="bulb-outline" size={15} color={colors.amber} />
          <View style={styles.diagnosisText}>
            <Text style={styles.tip}>{diagnosis.tip}</Text>
          </View>
        </View>
      ) : (
        <StagedProgressBar state={job.status} stageProgress={job.stage_progress} progress={job.progress} />
      )}

      <Pressable
        onPress={() => setExpanded((v) => !v)}
        style={styles.detailToggle}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={expanded ? '收起详情' : '查看详情'}
      >
        <Text style={styles.detailToggleText}>{expanded ? '收起详情' : '查看详情'}</Text>
        <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={12} color={colors.stone} />
      </Pressable>
      {expanded ? (
        <View style={styles.log}>
          {techRows.map(([k, v]) => (
            <Text key={k} style={styles.logLine} numberOfLines={1}>
              {k}: {v}
            </Text>
          ))}
          {logLines.length > 0 ? <View style={styles.logDivider} /> : null}
          {logLines.slice(-8).map((line, i) => (
            <Text key={`${i}-${line}`} style={styles.logLine} numberOfLines={3}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}

      {failed ? (
        <View style={styles.actions}>
          {diagnosis?.action === 'recapture' && onRecapture ? (
            <IconAction icon="videocam-outline" label="重新拍摄" tone="primary" onPress={onRecapture} />
          ) : null}
          {diagnosis?.action === 'node' && onOpenNode ? (
            <IconAction icon="desktop-outline" label="查看电脑" tone="primary" onPress={onOpenNode} />
          ) : null}
          <View style={{ flex: 1 }} />
          {onDismiss ? <IconAction icon="close-circle-outline" label="忽略" onPress={onDismiss} /> : null}
        </View>
      ) : null}

      {active ? (
        <View style={styles.actions}>
          {!online ? <Text style={styles.note}>电脑离线 · 进度暂停刷新</Text> : null}
          <View style={{ flex: 1 }} />
          <IconAction
            icon="close-circle-outline"
            label={busy ? '取消中…' : '取消生成'}
            tone="danger"
            disabled={!online || busy}
            onPress={confirmCancel}
          />
        </View>
      ) : null}
    </View>
  );
}

export interface QueueSectionProps {
  tasks: UploadTask[];
  jobs: JobStatus[];
  online: boolean;
  /** A node is paired (credentials saved), regardless of whether it is reachable right now. */
  paired: boolean;
  /** Opens pairing (Node tab + scanner) from an upload card that is waiting for a node. */
  onPair?: () => void;
  /** "重新拍摄" on a failed job whose fix is a better capture (low overlap, blur, …). */
  onRecapture?: () => void;
  /** "查看节点" on a failed job whose fix is on the computer (missing engine, full disk). */
  onOpenNode?: () => void;
}

const FAILED_WINDOW_MS = 24 * 3600 * 1000;
const DISMISSED_KEY = 'dismissed_failed_jobs';
const DISMISSED_MAX = 60;

/** Dismissed failed jobs survive app restarts, so a failure never clutters the gallery for good. */
const dismissedStore = createStore<{ ids: readonly string[] }>({ ids: [] });
let dismissedLoaded = false;

function loadDismissed(): void {
  if (dismissedLoaded) return;
  dismissedLoaded = true;
  getSetting(DISMISSED_KEY)
    .then((raw) => {
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const saved = parsed.filter((v): v is string => typeof v === 'string');
      dismissedStore.set((prev) => ({ ids: Array.from(new Set([...prev.ids, ...saved])).slice(0, DISMISSED_MAX) }));
    })
    .catch(() => undefined);
}

function dismissJob(jobId: string): void {
  const ids = [jobId, ...dismissedStore.get().ids.filter((id) => id !== jobId)].slice(0, DISMISSED_MAX);
  dismissedStore.set({ ids });
  void setSetting(DISMISSED_KEY, JSON.stringify(ids)).catch(() => undefined);
}

function QueueSectionImpl({ tasks, jobs, online, paired, onPair, onRecapture, onOpenNode }: QueueSectionProps): JSX.Element | null {
  const dismissedIds = useStore(dismissedStore, (s) => s.ids);
  const uploadLive = useStore(uploadStore, (s) => ({ activeId: s.activeId, speedBps: s.speedBps }));
  const dismissed = useMemo(() => new Set(dismissedIds), [dismissedIds]);
  useEffect(loadDismissed, []);

  const visibleJobs = useMemo(
    () =>
      jobs.filter((j) => {
        if (ACTIVE_JOB_STATES.includes(j.status)) return true;
        if (j.status !== 'FAILED' || dismissed.has(j.job_id)) return false;
        const t = Date.parse(j.updated_at);
        return Number.isFinite(t) && Date.now() - t < FAILED_WINDOW_MS;
      }),
    [jobs, dismissed],
  );
  const jobIds = useMemo(() => new Set(jobs.map((j) => j.job_id)), [jobs]);
  // A completed upload is represented by its job card once the Worker reports it.
  const visibleTasks = tasks.filter((t) => !(t.status === 'completed' && t.jobId && jobIds.has(t.jobId)));

  if (visibleTasks.length === 0 && visibleJobs.length === 0) return null;
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>上传与生成</Text>
        <Text style={styles.sectionCount}>{visibleTasks.length + visibleJobs.length}</Text>
      </View>
      {visibleTasks.map((t) => (
        <UploadCard
          key={t.id}
          task={t}
          online={online}
          paired={paired}
          speedBps={uploadLive.activeId === t.id ? uploadLive.speedBps : null}
          onPair={onPair}
        />
      ))}
      {visibleJobs.map((j) => (
        <JobCard
          key={j.job_id}
          job={j}
          online={online}
          onDismiss={j.status === 'FAILED' ? () => dismissJob(j.job_id) : undefined}
          onRecapture={onRecapture}
          onOpenNode={onOpenNode}
        />
      ))}
    </View>
  );
}

export const QueueSection = memo(QueueSectionImpl);

const styles = StyleSheet.create({
  // Tablets: a readable column instead of 1100 dp wide progress bars.
  section: { marginBottom: spacing.xl, gap: spacing.md, width: '100%', maxWidth: 720, alignSelf: 'flex-start' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  sectionTitle: { fontSize: 13, fontWeight: '700', color: colors.ink, letterSpacing: 0.4 },
  sectionCount: {
    ...mono,
    fontSize: 11,
    color: colors.amber,
    backgroundColor: colors.amberSoft,
    paddingHorizontal: 6,
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.md,
    padding: spacing.lg,
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    ...shadow.card,
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  iconBubble: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  headText: { flex: 1, minWidth: 0 },
  cardTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: colors.ink },
  status: { fontSize: 12, lineHeight: 17, fontWeight: '600', marginTop: 2 },
  engine: { ...mono, fontSize: 11, fontWeight: '400', color: colors.stoneLight },
  pct: { ...mono, fontSize: 14, fontWeight: '600', color: colors.ink },
  eta: { alignItems: 'flex-end' },
  etaLabel: { fontSize: 10, color: colors.stoneLight },
  etaValue: { ...mono, fontSize: 13, fontWeight: '600', color: colors.ink },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: -spacing.xs },
  metaMono: { ...mono, fontSize: 11, color: colors.stone },
  note: { fontSize: 12, lineHeight: 17, color: colors.stone },
  actions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: -spacing.sm, marginBottom: -spacing.sm },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    minHeight: TOUCH_MIN,
    minWidth: TOUCH_MIN,
    borderRadius: radius.sm,
  },
  actionText: { fontSize: 13, fontWeight: '600' },
  log: {
    gap: 2,
    backgroundColor: colors.paper,
    borderRadius: radius.sm,
    padding: spacing.sm,
    marginTop: -spacing.xs,
  },
  logLine: { ...mono, fontSize: 11, color: colors.stone },
  logDivider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: 4 },
  detailToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    minHeight: TOUCH_MIN,
    paddingHorizontal: spacing.xs,
    marginTop: -spacing.sm,
    marginBottom: -spacing.sm,
  },
  detailToggleText: { fontSize: 12, fontWeight: '600', color: colors.stone },
  diagnosis: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.sm,
    backgroundColor: colors.amberSoft,
  },
  diagnosisText: { flex: 1, minWidth: 0, gap: 2 },
  tip: { fontSize: 13, lineHeight: 19, color: colors.ink },
});
