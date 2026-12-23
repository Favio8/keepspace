/**
 * "上传与重建队列": local resumable chunk uploads (pause / resume / retry / remove) and
 * remote Worker jobs (staged deterministic progress, ETA, live `STEP x/y · PSNR` badge while
 * training, log tail, cancel -> DELETE /api/jobs/{id}). Failed jobs get a plain-language headline,
 * one concrete fixing tip and "重新拍摄 / 查看节点 / 忽略" actions; dismissals persist in SQLite.
 * Unpaired phones get a direct "去配对" path instead of a misleading "waiting for network".
 */
import { Ionicons } from '@expo/vector-icons';
import { memo, useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { checkNode, isOnline } from '../services/nodeService';
import { cancelJob } from '../services/syncService';
import { MANUAL_PAUSE, pauseTask, removeTask, resumeTask, uploadPercent, uploadedBytes } from '../services/uploadQueue';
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
  hashing: '校验文件',
  pending: '等待上传',
  uploading: '分片上传中',
  paused: '已暂停',
  completing: '合并校验中',
  completed: '已提交重建',
  failed: '上传失败',
  cancelled: '已取消',
};

const JOB_LABEL: Record<JobState, string> = {
  QUEUED: '排队中',
  EXTRACTING: '抽帧清洗',
  SFM: '相机位姿解算',
  TRAINING: '3D 高斯训练',
  EXPORTING: '模型压缩导出',
  COMPLETED: '已完成',
  FAILED: '重建失败',
  CANCELLED: '已取消',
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
  onPair,
}: {
  task: UploadTask;
  online: boolean;
  paired: boolean;
  onPair?: () => void;
}): JSX.Element {
  const pct = uploadPercent(task);
  const s = task.status;
  const manual = s === 'paused' && task.error === MANUAL_PAUSE;
  /** Waiting on the network (not a user pause, not a failure). */
  const netPaused = s === 'paused' && !manual;
  const waitingForPair = !paired && s !== 'failed' && s !== 'completed' && !manual;
  const statusText = waitingForPair
    ? '尚未配对电脑节点 · 录像已安全保存在手机'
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
  const canRetry = paired && s === 'failed';

  const confirmRemove = (): void => {
    Alert.alert('移除上传任务？', '手机上的这段录像将被删除，已上传到节点的分片不受影响。', [
      { text: '保留', style: 'cancel' },
      { text: '移除', style: 'destructive', onPress: () => void removeTask(task.id) },
    ]);
  };

  const reconnect = (): void => {
    void checkNode().then(() => {
      if (isOnline()) {
        void resumeTask(task.id);
        showToast('已重新连上节点', { tone: 'success', detail: '继续分片上传' });
      } else {
        showToast('仍未连上节点', { detail: '请确认手机与电脑在同一 Wi-Fi，或 Tailscale 已连接' });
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
          <Text style={[styles.status, { color: waitingForPair ? colors.stone : uploadColor(s) }]} numberOfLines={2}>
            {statusText}
          </Text>
        </View>
        <Text style={styles.pct}>{formatPercent(pct)}</Text>
      </View>
      <ProgressBar value={pct} color={uploadColor(s)} />
      <View style={styles.metaRow}>
        <Text style={styles.metaMono}>
          {formatBytes(bytes)} / {formatBytes(task.totalSize)}
        </Text>
        {task.totalChunks > 0 && s !== 'hashing' ? (
          <Text style={styles.metaMono}>
            分片 {task.receivedChunks.length}/{task.totalChunks}
          </Text>
        ) : null}
      </View>
      {task.error && !manual && !waitingForPair ? (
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
          {canReconnect ? <IconAction icon="refresh" label="重试连接" tone="primary" onPress={reconnect} /> : null}
          {canResume ? (
            <IconAction icon="play" label="继续" tone="primary" onPress={() => void resumeTask(task.id)} />
          ) : null}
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
  // Failed cards show the raw Worker message only in the expandable log, never as the headline.
  const logLines = failed && job.error_message ? [...job.log_tail, job.error_message] : job.log_tail;

  const confirmCancel = (): void => {
    Alert.alert('取消重建？', '节点将停止该任务并释放 CPU/GPU，原始视频仍保留在节点上，可稍后重算。', [
      { text: '继续重建', style: 'cancel' },
      {
        text: '取消重建',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          cancelJob(job.job_id)
            .then(() => showToast('已取消重建', { tone: 'success', detail: '原始视频仍保留，可稍后重算' }))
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
            {diagnosis ? diagnosis.headline : job.stage_label || JOB_LABEL[job.status]}
            <Text style={styles.engine}>
              {'  '}
              {job.engine} · {job.preset}
            </Text>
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
            {job.error_code ? (
              <Text style={styles.code} numberOfLines={1}>
                {job.error_code}
              </Text>
            ) : null}
          </View>
        </View>
      ) : (
        <>
          {live ? (
            <View style={styles.liveRow} accessibilityLabel={`训练进度 ${live.steps}${live.psnr ? `，画质 ${live.psnr}` : ''}`}>
              <View style={styles.livePill}>
                <View style={styles.liveDot} />
                <Text style={styles.liveText} numberOfLines={1}>
                  {live.steps}
                </Text>
                {live.psnr ? (
                  <>
                    <Text style={styles.liveSep}>·</Text>
                    <Text style={styles.livePsnr} numberOfLines={1}>
                      {live.psnr}
                    </Text>
                  </>
                ) : null}
              </View>
            </View>
          ) : null}
          <StagedProgressBar state={job.status} stageProgress={job.stage_progress} progress={job.progress} />
        </>
      )}

      {logLines.length > 0 ? (
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          style={styles.log}
          accessibilityRole="button"
          accessibilityLabel={expanded ? '收起节点日志' : '展开节点日志'}
        >
          <Ionicons name={expanded ? 'chevron-down' : 'chevron-forward'} size={12} color={colors.stone} />
          <View style={{ flex: 1 }}>
            {(expanded ? logLines.slice(-8) : logLines.slice(-1)).map((line, i) => (
              <Text key={`${i}-${line}`} style={styles.logLine} numberOfLines={expanded ? 3 : 1}>
                {line}
              </Text>
            ))}
          </View>
        </Pressable>
      ) : null}

      {failed ? (
        <View style={styles.actions}>
          {diagnosis?.action === 'recapture' && onRecapture ? (
            <IconAction icon="videocam-outline" label="重新拍摄" tone="primary" onPress={onRecapture} />
          ) : null}
          {diagnosis?.action === 'node' && onOpenNode ? (
            <IconAction icon="desktop-outline" label="查看节点" tone="primary" onPress={onOpenNode} />
          ) : null}
          <View style={{ flex: 1 }} />
          {onDismiss ? <IconAction icon="close-circle-outline" label="忽略" onPress={onDismiss} /> : null}
        </View>
      ) : null}

      {active ? (
        <View style={styles.actions}>
          {!online ? <Text style={styles.note}>节点离线 · 进度暂停刷新</Text> : null}
          <View style={{ flex: 1 }} />
          <IconAction
            icon="close-circle-outline"
            label={busy ? '取消中…' : '取消重建'}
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
        <Text style={styles.sectionTitle}>上传与重建</Text>
        <Text style={styles.sectionCount}>{visibleTasks.length + visibleJobs.length}</Text>
      </View>
      {visibleTasks.map((t) => (
        <UploadCard key={t.id} task={t} online={online} paired={paired} onPair={onPair} />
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
    flexDirection: 'row',
    gap: spacing.xs,
    backgroundColor: colors.paper,
    borderRadius: radius.sm,
    padding: spacing.sm,
  },
  logLine: { ...mono, fontSize: 11, color: colors.stone },
  diagnosis: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.sm,
    backgroundColor: colors.amberSoft,
  },
  diagnosisText: { flex: 1, minWidth: 0, gap: 2 },
  tip: { fontSize: 13, lineHeight: 19, color: colors.ink },
  code: { ...mono, fontSize: 10, color: colors.stoneLight },
  liveRow: { flexDirection: 'row', marginTop: -spacing.xs, marginBottom: -spacing.xs },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 24,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: colors.paper,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    maxWidth: '100%',
  },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.amber },
  liveText: { ...mono, fontSize: 12, fontWeight: '600', color: colors.ink, flexShrink: 1 },
  liveSep: { fontSize: 12, color: colors.stoneLight },
  livePsnr: { ...mono, fontSize: 12, fontWeight: '700', color: colors.online },
});
