import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  cancelPhoneBackup, exportPhoneBackup, phoneBackupAvailable, phoneBackupStore,
  recoverPhoneBackup, restorePhoneBackup, type BackupSummary,
} from '../services/phoneBackup';
import { useStore } from '../state/store';
import { colors, radius, shadow, spacing, TOUCH_MIN, type } from '../theme/tokens';
import { formatBytes } from '../utils/format';
import { ProgressBar } from './ProgressBar';

const phases = {
  scan: '正在整理本机资料',
  choose: '请在系统文件选择器中选择文件或保存位置',
  write: '正在写入备份',
  verify: '正在回读并校验备份',
  read: '正在读取并校验备份',
  save: '正在保存独立副本',
  cancel: '正在取消',
};

function Button({ icon, label, primary, onPress }: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  primary?: boolean;
  onPress: () => void;
}) {
  const color = primary ? colors.onDark : colors.ink;
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({ pressed }) => [styles.button, primary && styles.primary, pressed && styles.pressed]}
    >
      <Ionicons name={icon} size={17} color={color} />
      <Text style={[type.label, styles.buttonText, { color }]}>{label}</Text>
    </Pressable>
  );
}

function Result({ info }: { info: BackupSummary }) {
  const missing = [
    [info.spaces - info.models, '个模型'], [info.missingPhotos, '张照片'],
    [info.missingAudio, '段环境音'], [info.missingCovers, '张封面'],
    [info.skippedTakes, '段原片'], [info.skippedSpaces, '个空间清单'],
    [info.missingLinks, '条原片关联'],
  ].filter(([n]) => n).map(([n, label]) => n + ' ' + label);
  return (
    <View style={styles.result}>
      <Text style={styles.detail}>
        {info.takes} 段原片 · {info.spaces} 个空间 · {info.models} 个模型{'\n'}
        {info.pins} 个锚点 · {info.drafts} 份草稿 · {info.photos} 张照片
        {info.bytes > 0 ? ' · ' + formatBytes(info.bytes) : ''}
      </Text>
      {missing.length > 0 && (
        <Text style={styles.warning}>
          备份中缺少{missing.join('、')}。请保留原手机资料，补齐文件后重新备份。
          {info.spaces > info.models ? '没有模型的空间无法查看 3D。' : ''}
        </Text>
      )}
    </View>
  );
}

export function BackupSection(): JSX.Element {
  const state = useStore(phoneBackupStore);
  const { phase, done, total } = state;
  const streaming = phase === 'write' || phase === 'verify' || phase === 'read';
  const percent = total > 0 ? Math.min(100, Math.floor(100 * done / total)) : 0;
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={styles.heading}>备份与恢复</Text>
      <View style={styles.card}>
        <Text style={styles.detail}>
          保存本机原片、空间清单、锚点、草稿和已下载的模型、声音及照片。不含未下载的资源、电脑历史和配对信息。
        </Text>
        {phoneBackupAvailable ? (
          <>
            <Text style={type.caption}>
              .ksbackup 文件未加密，可能包含位置和私人影像，请妥善保管。恢复会在相册中新增独立副本，不会覆盖原件或自动同步。分享 ZIP 不能用于恢复。
            </Text>
            {phase ? (
              <View style={styles.progress}>
                <Text style={type.label} accessibilityLiveRegion="polite">{phases[phase]}</Text>
                {streaming && total > 0 && (
                  <>
                    <ProgressBar value={percent} />
                    <Text style={type.caption}>{percent}% · {formatBytes(done)} / {formatBytes(total)}</Text>
                  </>
                )}
                {(streaming || phase === 'scan') && (
                  <Button icon="close-outline" label="取消" onPress={cancelPhoneBackup} />
                )}
              </View>
            ) : (
              <>
                {state.message ? (
                  <View accessibilityLiveRegion="polite" style={styles.result}>
                    <Text style={[type.label, state.error && styles.error]}>{state.message}</Text>
                    {state.result && <Result info={state.result} />}
                  </View>
                ) : null}
                <View style={styles.actions}>
                  {state.retryRecovery ? (
                    <Button primary icon="refresh-outline" label="继续恢复" onPress={recoverPhoneBackup} />
                  ) : (
                    <>
                      <Button primary icon="save-outline" label="导出备份" onPress={exportPhoneBackup} />
                      <Button icon="folder-open-outline" label="从备份恢复" onPress={restorePhoneBackup} />
                    </>
                  )}
                </View>
              </>
            )}
          </>
        ) : (
          <Text style={type.caption}>请使用安装版 KeepSpace 安卓应用进行手机备份和恢复，Expo Go 暂不支持。</Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: spacing.xl, gap: spacing.sm },
  heading: { ...type.label, fontWeight: '700', letterSpacing: 0.4 },
  card: {
    ...shadow.card, padding: spacing.lg, gap: spacing.md, borderRadius: radius.lg,
    backgroundColor: colors.card, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
  },
  detail: { ...type.caption, fontSize: 13, lineHeight: 20, color: colors.ink },
  warning: { ...type.caption, color: colors.ink, backgroundColor: colors.warnSoft, padding: spacing.sm, borderRadius: radius.sm },
  error: { color: colors.ink, backgroundColor: colors.errorSoft, padding: spacing.sm, borderRadius: radius.sm },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  button: {
    minHeight: Math.max(48, TOUCH_MIN), flexDirection: 'row', justifyContent: 'center', alignItems: 'center',
    gap: spacing.xs, backgroundColor: colors.inkSoft, borderRadius: radius.md,
    paddingHorizontal: spacing.sm, paddingVertical: spacing.sm, flexGrow: 1, minWidth: 112,
  },
  buttonText: { flexShrink: 1 },
  primary: { backgroundColor: colors.ink },
  pressed: { opacity: 0.72 },
  progress: { gap: spacing.sm },
  result: { gap: spacing.xs },
});
