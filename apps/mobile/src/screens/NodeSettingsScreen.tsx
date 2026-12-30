/**
 * Screen 4 · 节点与设置 (Node & Settings).
 * QR / manual pairing (3 s test via GET /api/pairing/info), a consumer "电脑空间" summary (free disk
 * + ready mode), preferences, the offline cache manager (per-space size, clear heavy assets, clear
 * all, delete a space locally or on the node via DELETE /api/spaces/{id}, re-download, push offline
 * edits) and a collapsed "技术详情" drawer (URL, CPU / RAM / disk, engines, GPU, version, Vault).
 *
 * The connection card shows the pairing test spinner and any error right above the fold, so the
 * result of a QR scan is visible without scrolling. Manual connection is tucked behind a toggle
 * once a node is paired.
 */
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type AlertButton,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTabBarClearance } from '../components/FloatingTabBar';
import { BackupSection } from '../components/BackupSection';
import { canGenerateHere, deviceStore, setAutomaticGeneration } from '../services/deviceReconstruction';
import { BreathingDot } from '../components/NodeStatusBadge';
import { ProgressBar } from '../components/ProgressBar';
import { QrScannerModal } from '../components/QrScannerModal';
import { showToast } from '../components/Toast';
import { toApiError } from '../services/apiClient';
import {
  checkNode,
  getClient,
  isHomeEndpointKind,
  isOnline,
  nodeStore,
  prefsStore,
  setGyroParallax,
  setNodeDetailActive,
  setWifiOnlyUpload,
  testAndSaveConnection,
  unpair,
} from '../services/nodeService';
import { bumpVault, resolveLegacyDeletes, resolveMetadata, deleteSpace, deleteSpaceAssets, downloadSpace, syncAll, syncStore } from '../services/syncService';
import { useStore } from '../state/store';
import { dirtySpaceIds, listPendingSync, oldDeletionSpaces } from '../storage/database';
import { listCachedSpaces } from '../storage/localVault';
import { colors, mono, radius, shadow, spacing, TOUCH_MIN, type } from '../theme/tokens';
import type { EndpointKind, NodeEndpoint } from '../types/contracts';
import type { CachedSpaceInfo } from '../types/local';
import { formatBytes, formatDateTime } from '../utils/format';
import { isValidBaseUrl, normalizeBaseUrl, type ParsedPairing } from '../utils/pairing';

const ENDPOINT_LABEL: Record<EndpointKind, string> = {
  usb: 'USB 直连',
  lan: '家庭局域网',
  tailscale: 'Tailscale',
  tunnel: '远程隧道',
  custom: '自定义地址',
};

export interface NodeSettingsScreenProps {
  active: boolean;
  /** Incremented by the shell to open the QR scanner (onboarding, deep "去配对" buttons). */
  scanRequest?: number;
}

function Section({ title, right, children }: { title: string; right?: JSX.Element | null; children: ReactNode }): JSX.Element {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {right ?? null}
      </View>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

function Meter({ label, value, detail }: { label: string; value: number; detail: string }): JSX.Element {
  const color = value >= 90 ? colors.error : value >= 75 ? colors.warn : colors.online;
  return (
    <View style={styles.meter}>
      <View style={styles.meterHead}>
        <Text style={styles.meterLabel}>{label}</Text>
        <Text style={styles.meterValue}>{detail}</Text>
      </View>
      <ProgressBar value={value} color={color} height={5} />
    </View>
  );
}

function KV({ k, v, path }: { k: string; v: string; path?: boolean }): JSX.Element {
  return (
    <View style={styles.kv}>
      <Text style={styles.kvKey}>{k}</Text>
      {/* Long Windows paths keep both the drive and the vault folder visible: C:/AAA…/vault */}
      <Text
        style={styles.kvVal}
        numberOfLines={path ? 1 : 2}
        ellipsizeMode={path ? 'middle' : 'tail'}
        selectable={!path}
        accessibilityLabel={`${k} ${v}`}
      >
        {v}
      </Text>
    </View>
  );
}

function SmallBtn({
  icon,
  label,
  a11yLabel,
  onPress,
  tone = 'default',
  disabled,
  busy,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  /** Omit for an icon-only 44×44 button (then pass a11yLabel). */
  label?: string;
  a11yLabel?: string;
  onPress: () => void;
  tone?: 'default' | 'danger' | 'primary';
  disabled?: boolean;
  busy?: boolean;
}): JSX.Element {
  const color = disabled ? colors.stoneLight : tone === 'danger' ? colors.error : tone === 'primary' ? colors.amber : colors.ink;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [styles.smallBtn, pressed && { backgroundColor: colors.inkSoft, transform: [{ scale: 0.97 }] }]}
      accessibilityRole="button"
      accessibilityLabel={label ?? a11yLabel}
      accessibilityState={{ disabled: !!disabled, busy: !!busy }}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : <Ionicons name={icon} size={15} color={color} />}
      {label ? <Text style={[styles.smallBtnText, { color }]}>{label}</Text> : null}
    </Pressable>
  );
}

export function NodeSettingsScreen({ active, scanRequest = 0 }: NodeSettingsScreenProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const clearance = useTabBarClearance();
  const node = useStore(nodeStore);
  const gyro = useStore(prefsStore, (s) => s.gyroParallax);
  const automatic = useStore(deviceStore, s => s.auto);
  const wifiOnly = useStore(prefsStore, (s) => s.wifiOnlyUpload);
  const sync = useStore(syncStore, (s) => ({ vaultVersion: s.vaultVersion, syncing: s.syncing, lastSyncAt: s.lastSyncAt, conflicts: s.conflicts }));

  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [techOpen, setTechOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [legacyDeletes,setLegacyDeletes] = useState<string[]>([]);
  const [cache, setCache] = useState<CachedSpaceInfo[]>([]);
  const [pending, setPending] = useState({ rows: 0, spaces: 0 });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearingAll, setClearingAll] = useState(false);
  const [syncingNow, setSyncingNow] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);

  const online = node.connection === 'online';
  const pairing = node.pairing;
  const mock = node.health?.mock_mode ?? pairing?.mock_mode ?? false;
  const paired = node.creds !== null;
  const showManual = manualOpen;
  const client = getClient();
  const totalBytes = cache.reduce((sum, c) => sum + c.sizeBytes, 0);
  const clearable = cache.filter((c) => c.hasSplat && client?.owns(c.id)).length;

  // Mirror the saved node into the manual form (initial load, QR scan, keepspace://pair deep link).
  // `pairedAt` also fires when a deep link re-pairs the very same URL + token, so an error left
  // over from an earlier failed manual test never sticks next to a fresh, working connection.
  useEffect(() => {
    if (node.creds) {
      setUrl(node.creds.baseUrl);
      setToken(node.creds.token);
      setFormError(null);
    }
  }, [node.creds?.baseUrl, node.creds?.token, node.pairedAt]);

  useEffect(() => {
    if (online) setFormError(null);
  }, [online]);

  useEffect(() => {
    if (scanRequest > 0) setScanning(true);
  }, [scanRequest]);

  // CPU / RAM / disk stats are only polled while this screen is visible.
  useEffect(() => {
    setNodeDetailActive(active);
    if (active && node.creds) void checkNode({ detail: true });
    return () => setNodeDetailActive(false);
  }, [active, node.creds]);

  const reloadCache = useCallback(async () => {
    try {
      // One walk of the vault: the total is the sum of the per-space sizes.
      const [list, rows, dirty] = await Promise.all([listCachedSpaces(), listPendingSync(), dirtySpaceIds()]);
      const owner = getClient();
      setLegacyDeletes((await oldDeletionSpaces()).filter(id => owner?.owns(id)));
      setCache(list.sort((a, b) => b.sizeBytes - a.sizeBytes));
      setPending({
        rows: rows.filter(r => owner?.owns(r.spaceId)).length,
        spaces: [...dirty].filter(id => owner?.owns(id)).length,
      });
    } catch {
      // Cache stats are informational only.
    }
  }, []);

  useEffect(() => {
    if (active) void reloadCache();
  }, [active, reloadCache, sync.vaultVersion, node.creds?.nodeId, sync.lastSyncAt]);

  const connect = useCallback(async (rawUrl: string, rawToken: string, extraEndpoints?: NodeEndpoint[]) => {
    setFormError(null);
    if (!isValidBaseUrl(rawUrl)) {
      setFormError('请输入有效地址，例如 http://192.168.1.42:8787');
      return;
    }
    if (!rawToken.trim()) {
      setFormError('请输入配对 Token');
      return;
    }
    setTesting(true);
    try {
      const info = await testAndSaveConnection(rawUrl, rawToken, extraEndpoints);
      setManualOpen(false);
      showToast(`已连接 ${info.node_name}`, {
        tone: 'success',
        detail: '可以开始同步与生成 3D 空间了',
        durationMs: 3600,
      });
      void syncAll();
    } catch (e) {
      const err = toApiError(e);
      if (err.isNetwork) {
        setFormError('未能连上电脑：请确认手机与电脑在同一 Wi-Fi，或已开启远程连接。离线空间仍可正常浏览。');
      } else if (err.code === 'ERR_UNAUTHORIZED' || err.status === 401) {
        setFormError('配对码无效或已过期，请在电脑上重新生成配对码');
      } else if (err.code === 'ERR_RATE_LIMITED' || err.status === 429) {
        setFormError('尝试过于频繁，请稍后再试');
      } else {
        // Raw error codes stay in the dev log; the card shows plain language.
        console.warn('[pair] connect failed', err.code, err.message);
        setFormError(err.message || '连接失败，请检查地址与配对码');
      }
    } finally {
      setTesting(false);
    }
  }, []);

  const onScanned = (p: ParsedPairing): void => {
    setScanning(false);
    setUrl(p.url);
    setToken(p.token);
    void connect(p.url, p.token, p.endpoints);
  };

  const confirmUnpair = (): void => {
    Alert.alert('解除配对？', '手机上已缓存的空间和离线修改都会保留，重新配对后继续同步。', [
      { text: '取消', style: 'cancel' },
      {
        text: '解除配对',
        style: 'destructive',
        onPress: () => {
          void unpair().then(() => {
            setToken('');
            setFormError(null);
            showToast('已解除配对');
          });
        },
      },
    ]);
  };

  const syncNow = async (): Promise<void> => {
    if (!node.creds) {
      showToast('尚未配对节点', { detail: '离线修改已安全保存在手机上' });
      return;
    }
    setSyncingNow(true);
    try {
      await checkNode();
      if (!isOnline()) {
        showToast('节点离线', { detail: '离线修改已保存，连上节点后自动同步' });
        return;
      }
      await syncAll();
      const err = syncStore.get().lastError;
      if (err) showToast('同步未全部完成', { tone: 'warn', detail: err.split('\n')[0] });
      else if ([...(await dirtySpaceIds())].some(id => getClient()?.owns(id)))
        showToast('仍有待处理的本机内容', { tone: 'warn', detail: '请检查锚点草稿或不同版本' });
      else showToast('当前电脑的离线修改已同步', { tone: 'success' });
    } finally {
      setSyncingNow(false);
      void reloadCache();
    }
  };

  const runManualCheck = useCallback(async () => {
    if (checkingNow) return;
    setCheckingNow(true);
    try {
      await checkNode({ detail: true, preferHome: true });
      const st = nodeStore.get();
      if (st.connection === 'online') {
        const route = isHomeEndpointKind(st.activeKind) || st.activeKind === null ? '家庭局域网' : '远程连接';
        showToast('电脑节点在线', { tone: 'success', detail: `当前通过${route}连接` });
      } else {
        showToast('暂时连不上电脑', {
          tone: 'warn',
          detail: st.lastError || '请确认电脑已启动 KeepSpace 且网络可达',
        });
      }
    } finally {
      setCheckingNow(false);
    }
  }, [checkingNow]);

  const clearAssets = (item: CachedSpaceInfo): void => {
    Alert.alert(
      `清除「${item.title}」的离线缓存？`,
      '核实电脑副本后将移除手机上的模型和环境音，保留封面、锚点与照片。之后点开空间才会重新下载。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清除',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusyId(item.id);
              try {
                const freed = await deleteSpaceAssets(item.id);
                bumpVault();
                showToast(`已释放 ${formatBytes(freed)}`, { detail: item.title });
              } catch (e) {
                showToast("未清除缓存", {tone:"warn", detail:toApiError(e).message});
              } finally {
                setBusyId(null);
                void reloadCache();
              }
            })();
          },
        },
      ],
    );
  };

  const clearAll = (): void => {
    if (clearable === 0) {
      showToast('没有可清除的 3D 模型', { detail: '封面、锚点与照片会一直保留' });
      return;
    }
    Alert.alert(
      '清除全部离线缓存？',
      `检查 ${clearable} 个空间，仅移除电脑已完整保存的模型和环境音。待同步及无法确认的空间会保留。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '全部清除',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setClearingAll(true);
              let freed = 0;
              try {
                let kept = 0;
                for (const c of cache) {
                  if (!c.hasSplat || !client?.owns(c.id)) continue;
                  try { freed += await deleteSpaceAssets(c.id); } catch { kept++; }
                }
                bumpVault();
                showToast(`已释放 ${formatBytes(freed)}`, { tone: kept ? 'warn' : 'success', detail: `已清除 ${clearable-kept} 个，保留 ${kept} 个` });
              } catch (e) {
                showToast('清除未全部完成', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
              } finally {
                setClearingAll(false);
                void reloadCache();
              }
            })();
          },
        },
      ],
    );
  };

  const runDelete = async (item: CachedSpaceInfo, remote: boolean, purgeOriginal = false): Promise<void> => {
    setBusyId(item.id);
    try {
      await deleteSpace(item.id, { remote,purgeOriginal });
      showToast(remote ? (purgeOriginal ? '空间与原片已删除' : '空间已删除，原片可在电脑恢复') : '已从手机删除', { tone: 'success', detail: item.title });
    } catch (e) {
      const err = toApiError(e);
      if (err.code === 'ERR_SPACE_BUSY') {
        showToast('该空间正在重建，暂时不能删除', { tone: 'warn', detail: '等重建完成或取消后再试' });
      } else {
        showToast('删除失败', { tone: 'warn', detail: err.message });
      }
    } finally {
      setBusyId(null);
      void reloadCache();
    }
  };

  const confirmDelete = (item: CachedSpaceInfo): void => {
    const onNode = syncStore.get().remote.some((r) => r.id === item.id);
    const canRemote = onNode && isOnline();
    const buttons: AlertButton[] = [{ text: '取消', style: 'cancel' }];
    if (canRemote) {
      buttons.push({
        text: '同时从电脑删除',
        style: 'destructive',
        onPress: () =>
          Alert.alert('从手机和电脑删除空间？', '将删除模型、锚点、照片和未同步内容。建议保留原片，之后可在电脑重新生成。', [
            {text:'取消',style:'cancel'},
            {text:'删除空间并保留原片',onPress:()=>void runDelete(item,true)},
            {text:'连同原片删除',style:'destructive',onPress:()=>Alert.alert('永久删除电脑原片？',
              '此操作无法撤销，独立备份与其他设备上的副本不受影响。',[
                {text:'取消',style:'cancel'},
                {text:'永久删除',style:'destructive',onPress:()=>void runDelete(item,true,true)},
              ])},
          ]),
      });
    }
    buttons.push({
      text: canRemote ? '仅删除手机副本' : '从手机删除',
      style: 'destructive',
      onPress: () => void runDelete(item, false),
    });
    const body = canRemote
      ? '仅删除手机副本会丢弃未同步修改。下次同步仍能看到封面，模型不会自动下载。'
      : onNode
        ? '只删除手机上的副本（含未同步的修改）。节点当前离线，电脑上的空间不受影响，下次同步会重新出现。'
        : '将删除手机上的模型、锚点、照片和未同步内容。原片单独保留。请先确认已有备份。';
    Alert.alert(`删除「${item.title}」？`, body, buttons);
  };

  const redownload = async (item: CachedSpaceInfo, confirmed = false): Promise<void> => {
    if (!confirmed) {
      Alert.alert('用电脑版本替换本机缓存？','如果电脑使用了较早的备份，手机上的新版可能被替换。需要时请先导出。',[
        {text:'取消',style:'cancel'},{text:'重新下载',onPress:()=>void redownload(item,true)},
      ]);
      return;
    }
    const client = getClient();
    if (!client || !isOnline()) {
      showToast('需要连接节点才能下载', { detail: '请检查 Wi-Fi 或 Tailscale' });
      return;
    }
    setBusyId(item.id);
    try {
      const dirty = await dirtySpaceIds();
      if (dirty.has(item.id)) {
        // Push local pin edits first so the fresh manifest from the node already contains them.
        await syncAll();
        if ((await dirtySpaceIds()).has(item.id)) {
          showToast('离线修改尚未同步，已取消重新下载', {
            tone: 'warn',
            detail: '为避免覆盖本地编辑，请先同步成功后再重下',
          });
          return;
        }
      }
      await downloadSpace(client, item.id, { force: true, splat: 'always' });
      bumpVault();
      showToast('已重新下载', { tone: 'success', detail: item.title });
    } catch (e) {
      showToast('下载失败', { tone: 'warn', detail: toApiError(e).message });
    } finally {
      setBusyId(null);
      void reloadCache();
    }
  };

  const statusLabel = testing
    ? '正在测试连接…'
    : node.connection === 'online'
      ? isHomeEndpointKind(node.activeKind) || node.activeKind === null
        ? '在线 · 家庭高速'
        : '在线 · 远程连接'
      : node.connection === 'checking'
        ? '连接中…'
        : node.connection === 'offline'
          ? '离线'
          : '未配对';
  const statusColor = testing
    ? colors.warn
    : node.connection === 'online'
      ? colors.online
      : node.connection === 'checking'
        ? colors.warn
        : colors.stoneLight;
  const diskUsed = pairing ? Math.max(0, pairing.disk_total_bytes - pairing.disk_free_bytes) : 0;
  const diskPct = pairing && pairing.disk_total_bytes > 0 ? (diskUsed / pairing.disk_total_bytes) * 100 : 0;
  const nodeName = node.creds?.nodeName ?? pairing?.node_name ?? null;
  const engineReady = !pairing
    ? null
    : mock || pairing.engine === 'mock'
      ? '演示模式'
      : pairing.engine === 'gsplat'
        ? '云端加速就绪'
        : pairing.engine === 'brush'
          ? '电脑本地就绪'
          : '生成服务就绪';

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: clearance + spacing.xxl }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        <Text style={styles.heading}>设置</Text>
        <Text style={styles.sub}>原片和本机空间保存在手机上。换机或卸载前请先备份。</Text>
        <BackupSection />

        {/* Connection */}
        <View style={[styles.card, styles.hero]}>
          <View style={styles.heroHead}>
            {testing ? (
              <ActivityIndicator size="small" color={colors.amber} />
            ) : (
              <BreathingDot color={statusColor} active={node.connection === 'online' || node.connection === 'checking'} size={10} />
            )}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.heroName} numberOfLines={1}>
                {nodeName ? `电脑 · ${nodeName}` : paired ? '计算设备' : '使用电脑增强画质'}
              </Text>
              <Text style={[styles.heroStatus, { color: statusColor }]} numberOfLines={1}>
                {statusLabel}
                {!testing && node.lastCheckedAt ? (
                  <Text style={styles.heroTime}>  {formatDateTime(new Date(node.lastCheckedAt).toISOString())}</Text>
                ) : null}
              </Text>
            </View>
            {mock && online ? (
              <View style={styles.mockPill}>
                <Text style={styles.mockText}>演示模式</Text>
              </View>
            ) : null}
          </View>
          {node.creds ? null : (
            <Text style={styles.heroHint}>可选。需要处理更大的场景时，打开电脑端 KeepSpace，扫描配对码。</Text>
          )}
          {formError ? (
            <View style={styles.heroError} accessibilityLiveRegion="polite">
              <Ionicons name="alert-circle-outline" size={16} color={colors.error} />
              <Text style={styles.heroErrorText}>{formError}</Text>
            </View>
          ) : node.connection === 'offline' && node.lastError ? (
            node.lastError.includes('配对码') || node.lastError.includes('频繁') ? (
              <View style={styles.heroError} accessibilityLiveRegion="polite">
                <Ionicons name="alert-circle-outline" size={16} color={colors.error} />
                <Text style={styles.heroErrorText}>{node.lastError}</Text>
              </View>
            ) : (
              <Text style={styles.heroErr} numberOfLines={2}>
                暂时连不上电脑 · 离线空间仍可正常浏览
              </Text>
            )
          ) : null}
          <View style={styles.heroActions}>
            <Pressable
              onPress={() => setScanning(true)}
              disabled={testing}
              style={({ pressed }) => [styles.scanBtn, (pressed || testing) && styles.pressed]}
              accessibilityRole="button"
            >
              <Ionicons name="qr-code-outline" size={18} color={colors.white} />
              <Text style={styles.scanText}>{paired ? '重新扫码' : '扫码配对'}</Text>
            </Pressable>
            {node.creds ? (
              <>
                <SmallBtn
                  icon="pulse-outline"
                  label="检测"
                  onPress={() => void runManualCheck()}
                  busy={checkingNow || node.connection === 'checking'}
                />
                <SmallBtn icon="unlink-outline" label="解除" tone="danger" onPress={confirmUnpair} />
              </>
            ) : null}
          </View>
        </View>

        {/* Manual */}
        <View style={styles.section}>
            <Pressable
              onPress={() => setManualOpen((v) => !v)}
              style={styles.disclosure}
              accessibilityRole="button"
              accessibilityState={{ expanded: manualOpen }}
            >
              <Text style={styles.sectionTitle}>手动连接 · 局域网 / Tailscale</Text>
              <Ionicons name={manualOpen ? 'chevron-up' : 'chevron-down'} size={16} color={colors.stone} />
            </Pressable>
          {showManual ? (
            <View style={styles.card}>
              <Text style={styles.label}>节点地址</Text>
              <TextInput
                value={url}
                onChangeText={(v) => {
                  setUrl(v);
                  if (formError) setFormError(null);
                }}
                placeholder="http://192.168.1.42:8787"
                placeholderTextColor={colors.stoneLight}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={styles.input}
              />
              <Text style={styles.label}>配对 Token</Text>
              <View style={styles.tokenRow}>
                <TextInput
                  value={token}
                  onChangeText={(v) => {
                    setToken(v);
                    if (formError) setFormError(null);
                  }}
                  placeholder="ks_xxxxxxxx"
                  placeholderTextColor={colors.stoneLight}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry={!showToken}
                  style={[styles.input, styles.tokenInput]}
                />
                <Pressable
                  onPress={() => setShowToken((v) => !v)}
                  style={styles.eye}
                  accessibilityRole="button"
                  accessibilityLabel={showToken ? '隐藏 Token' : '显示 Token'}
                >
                  <Ionicons name={showToken ? 'eye-off-outline' : 'eye-outline'} size={18} color={colors.stone} />
                </Pressable>
              </View>
              <View style={styles.tip}>
                <Ionicons name="globe-outline" size={15} color={colors.amber} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.tipTitle}>远程连接（Tailscale）指引</Text>
                  <Text style={styles.tipBody}>
                    不在同一 Wi-Fi 时：电脑和手机都登录同一个 Tailscale 账号，地址填电脑的 Tailscale IP，例如{' '}
                    <Text style={styles.tipMono}>http://100.x.x.x:8787</Text>
                  </Text>
                </View>
              </View>
              <Pressable
                onPress={() => void connect(url, token)}
                disabled={testing}
                style={({ pressed }) => [styles.primaryBtn, (pressed || testing) && styles.pressed]}
                accessibilityRole="button"
              >
                {testing ? <ActivityIndicator color={colors.white} /> : <Ionicons name="flash-outline" size={18} color={colors.white} />}
                <Text style={styles.primaryText}>{testing ? '正在测试（3 秒）…' : '测试并保存连接'}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {/* Consumer summary: free disk space + active mode. Engineering telemetry lives in 技术详情. */}
        {paired && <Section
          title="电脑空间"
          right={
            mock ? (
              <View style={styles.mockPill}>
                <Text style={styles.mockText}>演示模式</Text>
              </View>
            ) : null
          }
        >
          {pairing ? (
            <>
              <Meter label="电脑剩余空间" value={diskPct} detail={formatBytes(pairing.disk_free_bytes)} />
              {engineReady ? (
                <View style={styles.readyRow}>
                  <Ionicons name="checkmark-circle-outline" size={15} color={online ? colors.online : colors.stoneLight} />
                  <Text style={styles.readyText}>{engineReady}</Text>
                </View>
              ) : null}
              {!online ? <Text style={styles.stale}>电脑离线 · 以上为最近一次读数</Text> : null}
            </>
          ) : (
            <Text style={styles.empty}>{node.creds ? '等待电脑响应…' : '配对后显示电脑剩余空间'}</Text>
          )}
        </Section>}

        {/* Preferences */}
        <Section title="偏好">
          {canGenerateHere && <>
            <View style={styles.prefRow}>
              <Ionicons name="cube-outline" size={18} color={colors.stone} />
              <View style={{ flex: 1 }}>
                <Text style={styles.prefTitle}>拍摄或导入后在本机生成</Text>
                <Text style={styles.prefSub}>只在手机上计算。低电量、节电或温度偏高时仅保存原片。</Text>
              </View>
              <Switch value={automatic} accessibilityLabel="自动在本机生成"
                onValueChange={v => void setAutomaticGeneration(v).catch(() => showToast('偏好保存失败'))}
                trackColor={{ false: colors.border, true: colors.amberMuted }}
                thumbColor={automatic ? colors.amber : colors.card} />
            </View>
            <View style={styles.divider} />
          </>}
          <View style={styles.prefRow}>
            <Ionicons name="phone-portrait-outline" size={18} color={colors.stone} />
            <View style={{ flex: 1 }}>
              <Text style={styles.prefTitle}>相册陀螺仪视差</Text>
              <Text style={styles.prefSub}>转动手机时卡片微微浮动（±6px），关闭可省电</Text>
            </View>
            <Switch
              value={gyro}
              onValueChange={(v) => void setGyroParallax(v)}
              trackColor={{ false: colors.border, true: colors.amberMuted }}
              thumbColor={gyro ? colors.amber : colors.card}
            />
          </View>
          <View style={styles.divider} />
          <View style={styles.prefRow}>
            <Ionicons name="wifi-outline" size={18} color={colors.stone} />
            <View style={{ flex: 1 }}>
              <Text style={styles.prefTitle}>仅在家中 Wi-Fi 自动续传</Text>
              <Text style={styles.prefSub}>只续传你已选择发送的原片，也支持 USB 直连。</Text>
            </View>
            <Switch
              value={wifiOnly}
              onValueChange={(v) => void setWifiOnlyUpload(v)}
              trackColor={{ false: colors.border, true: colors.amberMuted }}
              thumbColor={wifiOnly ? colors.amber : colors.card}
            />
          </View>
        </Section>

        {/* Offline cache */}
        <Section title="本机空间" right={<Text style={styles.total}>{formatBytes(totalBytes)}</Text>}>
          {paired && <>
          <View style={styles.syncRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.prefTitle}>离线修改</Text>
              <Text style={styles.prefSub}>
                {pending.spaces > 0 ? `${pending.spaces} 个空间有待同步修改` : '当前电脑没有待同步修改'}
                {sync.lastSyncAt ? `  · 上次 ${formatDateTime(new Date(sync.lastSyncAt).toISOString())}` : ''}
              </Text>
            </View>
          </View>
          <Pressable
            onPress={() => void syncNow()}
            disabled={syncingNow || sync.syncing}
            style={({ pressed }) => [styles.outlineBtn, pressed && { backgroundColor: colors.amberSoft }]}
            accessibilityRole="button"
          >
            {syncingNow || sync.syncing ? (
              <ActivityIndicator size="small" color={colors.amber} />
            ) : (
              <Ionicons name="sync-outline" size={16} color={colors.amber} />
            )}
            <Text style={styles.outlineText}>立即同步离线修改</Text>
          </Pressable>

          <View style={styles.divider} />
          </>}
          {cache.length === 0 ? (
            <Text style={styles.empty}>还没有保存在本机的空间</Text>
          ) : (
            <>
              {cache.map((c) => (
                <View key={c.id} style={styles.cacheRow}>
                  <View style={[styles.cacheIcon, !c.hasSplat && { backgroundColor: colors.inkSoft }]}>
                    <Ionicons
                      name={c.hasSplat ? 'cloud-done-outline' : 'cloud-outline'}
                      size={15}
                      color={c.hasSplat ? colors.online : colors.stoneLight}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.cacheTitle} numberOfLines={1}>
                      {c.title}
                    </Text>
                    <Text style={styles.cacheSize} numberOfLines={1}>
                      {formatBytes(c.sizeBytes)} · {c.id.startsWith('local~') ? '手机保存' : client?.owns(c.id) ? '当前电脑' : '其他来源'} · {c.hasSplat ? '可离线浏览' : '未下载'}
                    </Text>
                  </View>
                  {busyId === c.id ? (
                    <View style={styles.cacheBusy}>
                      <ActivityIndicator size="small" color={colors.amber} />
                    </View>
                  ) : (
                    <>
                      {online && legacyDeletes.includes(c.id) && <SmallBtn icon="git-merge-outline"
                        a11yLabel="确认旧版离线删除" onPress={() => {
                          const choose = (remove: boolean) => void resolveLegacyDeletes(c.id,remove)
                            .then(reloadCache).catch(e=>Alert.alert('同步失败',String(e)));
                          Alert.alert('确认旧版离线删除','旧版未保存删除前的内容，电脑可能有更新。选择是否继续删除这些锚点。',[
                            {text:'取消',style:'cancel'},{text:'保留电脑版',onPress:()=>choose(false)},
                            {text:'确认删除',style:'destructive',onPress:()=>choose(true)},
                          ]);
                        }} />}
                      {online && client?.owns(c.id) && sync.conflicts[c.id]?.length > 0 && <SmallBtn icon="git-compare-outline"
                        a11yLabel="选择要保留的版本" onPress={() => {
                          const kind = sync.conflicts[c.id][0];
                          const name = kind === 'meta' ? '标题' : '默认视角';
                          const choose = (local: boolean) => void resolveMetadata(c.id, local, kind)
                            .then(reloadCache).catch(e => Alert.alert('暂未同步', String(e)));
                          Alert.alert(`选择要保留的${name}`, `仅更新${name}，其他编辑不会改变。`, [
                            { text:'取消',style:'cancel' },{text:'保留手机版本',onPress:()=>choose(true)},
                            {text:'使用电脑版本',onPress:()=>choose(false)},
                          ]);
                        }} />}
                      {client?.owns(c.id) && <SmallBtn icon="download-outline" label="重下" onPress={() => void redownload(c)} disabled={!online || clearingAll} />}
                      {c.hasSplat && client?.owns(c.id) ? (
                        <SmallBtn icon="layers-outline" label="清除" tone="danger" onPress={() => clearAssets(c)} disabled={!online || clearingAll} />
                      ) : null}
                      <SmallBtn
                        icon="trash-outline"
                        a11yLabel={`删除空间 ${c.title}`}
                        tone="danger"
                        onPress={() => confirmDelete(c)}
                        disabled={clearingAll}
                      />
                    </>
                  )}
                </View>
              ))}
              {paired && <>
              <View style={styles.divider} />
              <Pressable
                onPress={clearAll}
                disabled={!online || clearingAll || clearable === 0}
                style={({ pressed }) => [styles.dangerBtn, (pressed || clearingAll) && { backgroundColor: colors.errorSoft }]}
                accessibilityRole="button"
              >
                {clearingAll ? (
                  <ActivityIndicator size="small" color={colors.error} />
                ) : (
                  <Ionicons name="trash-bin-outline" size={16} color={clearable === 0 ? colors.stoneLight : colors.error} />
                )}
                <Text style={[styles.dangerText, clearable === 0 && { color: colors.stoneLight }]}>
                  一键清除全部缓存{clearable > 0 ? `（${clearable} 个模型）` : ''}
                </Text>
              </Pressable>
              <Text style={styles.cacheNote}>仅清理已在当前电脑核实的模型。手机生成的空间和原片会保留。</Text>
              </>}
            </>
          )}
        </Section>

        {/* Technical details: everything an engineer needs, one tap away, collapsed by default. */}
        {paired ? (
          <View style={styles.section}>
            <Pressable
              onPress={() => setTechOpen((v) => !v)}
              style={styles.disclosure}
              accessibilityRole="button"
              accessibilityState={{ expanded: techOpen }}
            >
              <Text style={styles.sectionTitle}>技术详情</Text>
              <Ionicons name={techOpen ? 'chevron-up' : 'chevron-down'} size={16} color={colors.stone} />
            </Pressable>
            {techOpen ? (
              <View style={styles.card}>
                {node.creds ? <KV k="当前地址" v={node.creds.baseUrl} /> : null}
                {node.creds?.endpoints && node.creds.endpoints.length > 0 ? (
                  <View style={styles.endpointList}>
                    <Text style={styles.endpointHeading}>已保存连接线路</Text>
                    {node.creds.endpoints.map((ep) => {
                      const isActive =
                        online && node.creds !== null && normalizeBaseUrl(ep.url) === normalizeBaseUrl(node.creds.baseUrl);
                      return (
                        <View key={`${ep.kind}:${ep.url}`} style={styles.endpointRow}>
                          <Text style={styles.endpointKind} numberOfLines={1}>
                            {ENDPOINT_LABEL[ep.kind]}
                          </Text>
                          <Text style={styles.endpointUrl} numberOfLines={1} ellipsizeMode="middle" selectable>
                            {ep.url}
                          </Text>
                          {isActive ? (
                            <View style={styles.activePill}>
                              <Text style={styles.activePillText}>当前</Text>
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
                {pairing ? (
                  <>
                    <Meter label="CPU" value={pairing.cpu_percent} detail={`${pairing.cpu_percent.toFixed(1)}%`} />
                    <Meter label="内存" value={pairing.memory_percent} detail={`${pairing.memory_percent.toFixed(1)}%`} />
                    <Meter
                      label="磁盘"
                      value={diskPct}
                      detail={`${formatBytes(pairing.disk_free_bytes)} 可用 / ${formatBytes(pairing.disk_total_bytes)}`}
                    />
                    <View style={styles.divider} />
                    <KV k="主机名" v={pairing.node_name || '—'} />
                    <KV
                      k="重建引擎"
                      v={`${pairing.engine}${pairing.mock_mode ? ' [MOCK]' : ''}${pairing.available_engines.length ? `  (${pairing.available_engines.join(' / ')})` : ''}`}
                    />
                    <KV k="GPU" v={pairing.gpu_info || '—'} />
                    <KV k="版本" v={pairing.version} />
                    <KV k="Vault" v={pairing.vault_path} path />
                  </>
                ) : (
                  <Text style={styles.empty}>等待电脑响应…</Text>
                )}
                {node.lastError ? <KV k="最近错误" v={node.lastError} /> : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      <QrScannerModal visible={scanning} onClose={() => setScanning(false)} onResult={onScanned} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.paper },
  content: { paddingHorizontal: spacing.lg, paddingTop: spacing.md, width: '100%', maxWidth: 720, alignSelf: 'center' },
  pressed: { opacity: 0.85, transform: [{ scale: 0.98 }] },
  heading: { ...type.display },
  sub: { ...type.caption, marginTop: 4, marginBottom: spacing.xl },
  section: { marginTop: spacing.xl },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.sm },
  sectionTitle: { fontSize: 13, lineHeight: 18, fontWeight: '700', color: colors.ink, letterSpacing: 0.4, flexShrink: 1 },
  disclosure: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: TOUCH_MIN,
    marginBottom: spacing.xs,
  },
  card: {
    backgroundColor: colors.card,
    borderRadius: radius.lg,
    padding: spacing.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    gap: spacing.md,
    ...shadow.card,
  },
  hero: { gap: spacing.md },
  heroHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  heroName: { ...type.title },
  heroStatus: { fontSize: 13, fontWeight: '600', marginTop: 2 },
  heroTime: { ...mono, fontSize: 11, fontWeight: '400', color: colors.stoneLight },
  heroHint: { ...type.caption, fontSize: 13, lineHeight: 19 },
  heroErr: { fontSize: 12, color: colors.stone },
  heroError: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.errorSoft,
  },
  heroErrorText: { flex: 1, fontSize: 13, lineHeight: 19, color: colors.error },
  heroActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  scanBtn: {
    flex: 1,
    height: 46,
    borderRadius: radius.pill,
    backgroundColor: colors.ink,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  scanText: { color: colors.white, fontSize: 15, fontWeight: '700' },
  mockPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.sm, backgroundColor: colors.amberSoft },
  mockText: { fontSize: 11, fontWeight: '700', color: colors.amber },
  readyRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  readyText: { fontSize: 13, fontWeight: '600', color: colors.ink },
  label: { ...type.label, marginBottom: -spacing.xs },
  input: {
    height: 46,
    borderRadius: radius.md,
    backgroundColor: colors.paper,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    fontSize: 15,
    color: colors.ink,
  },
  tokenRow: { flexDirection: 'row', alignItems: 'center' },
  /** Room for the 44 dp eye button so long tokens never run under it. */
  tokenInput: { flex: 1, ...mono, paddingRight: TOUCH_MIN },
  eye: {
    position: 'absolute',
    right: 1,
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tip: {
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.amberSoft,
  },
  tipTitle: { fontSize: 13, lineHeight: 18, fontWeight: '700', color: colors.ink },
  tipBody: { fontSize: 12, lineHeight: 18, color: colors.stone, marginTop: 2 },
  tipMono: { ...mono, fontSize: 12, color: colors.ink },
  primaryBtn: {
    height: 48,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  primaryText: { color: colors.white, fontSize: 15, fontWeight: '700' },
  meter: { gap: 6 },
  meterHead: { flexDirection: 'row', justifyContent: 'space-between' },
  meterLabel: { fontSize: 13, color: colors.ink, fontWeight: '600' },
  meterValue: { ...mono, fontSize: 12, color: colors.stone },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  kv: { flexDirection: 'row', gap: spacing.md },
  kvKey: { width: 64, fontSize: 12, color: colors.stone },
  kvVal: { ...mono, flex: 1, minWidth: 0, fontSize: 12, color: colors.ink },
  endpointList: { gap: spacing.xs },
  endpointHeading: { fontSize: 12, fontWeight: '600', color: colors.stone },
  endpointRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  endpointKind: { width: 64, fontSize: 11, color: colors.stone },
  endpointUrl: { ...mono, flex: 1, minWidth: 0, fontSize: 11, color: colors.ink },
  activePill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.sm,
    backgroundColor: colors.onlineSoft,
  },
  activePillText: { fontSize: 10, fontWeight: '700', color: colors.online },
  stale: { ...type.caption },
  empty: { ...type.caption, fontSize: 13 },
  prefRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  prefTitle: { fontSize: 15, fontWeight: '600', color: colors.ink },
  prefSub: { ...type.caption, marginTop: 2 },
  total: { ...mono, fontSize: 13, fontWeight: '600', color: colors.ink },
  syncRow: { flexDirection: 'row', alignItems: 'center' },
  outlineBtn: {
    height: TOUCH_MIN,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.amberMuted,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  outlineText: { color: colors.amber, fontSize: 14, fontWeight: '700' },
  dangerBtn: {
    height: TOUCH_MIN,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.errorSoft,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  dangerText: { color: colors.error, fontSize: 14, fontWeight: '700' },
  cacheNote: { ...type.caption, textAlign: 'center' },
  cacheRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  cacheIcon: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.onlineSoft,
    marginRight: spacing.xs,
  },
  cacheTitle: { fontSize: 14, fontWeight: '600', color: colors.ink },
  cacheSize: { ...mono, fontSize: 11, color: colors.stone, marginTop: 1 },
  cacheBusy: { width: TOUCH_MIN, height: TOUCH_MIN, alignItems: 'center', justifyContent: 'center' },
  smallBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    minHeight: TOUCH_MIN,
    minWidth: TOUCH_MIN,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.sm,
  },
  smallBtnText: { fontSize: 12, fontWeight: '600' },
});
