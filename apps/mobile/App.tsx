/**
 * KeepSpace mobile root.
 * GestureHandlerRootView + SafeAreaProvider, one-time service bootstrap, a two-tab shell
 * (相册 / 节点) with a full-screen capture mode and the 3D viewer as an overlay "modal".
 * The viewer is an absolute overlay rather than RN <Modal> so the root ToastHost stays on top.
 * Both immersive overlays fade in / out over ~200 ms.
 *
 * Deep links: `keepspace://pair?url=...&token=...` (cold start via getInitialURL, warm via the
 * 'url' event) wait for recording, import and detail screens to finish before changing tabs.
 */
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, BackHandler, Easing, Linking, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { CaptureDetail } from './src/components/CaptureDetail';
import { LocalGeneration } from './src/components/LocalGeneration';
import { FloatingTabBar, type TabKey } from './src/components/FloatingTabBar';
import { LaunchSplash } from './src/components/LaunchSplash';
import { showToast, ToastHost } from './src/components/Toast';
import { CaptureScreen } from './src/screens/CaptureScreen';
import { NodeSettingsScreen } from './src/screens/NodeSettingsScreen';
import { SpaceViewerScreen } from './src/screens/SpaceViewerScreen';
import { SpacesScreen } from './src/screens/SpacesScreen';
import { toApiError } from './src/services/apiClient';
import { bootstrap } from './src/services/bootstrap';
import { canGenerateHere, deviceStore, generateDeviceSpace } from './src/services/deviceReconstruction';
import { importVideo, recoverPendingVideoImport } from './src/services/importVideo';
import { nodeStore, testAndSaveConnection } from './src/services/nodeService';
import { syncAll, syncStore } from './src/services/syncService';
import { isTransferring, uploadStore } from './src/services/uploadQueue';
import { useStore } from './src/state/store';
import { colors } from './src/theme/tokens';
import { ACTIVE_JOB_STATES } from './src/types/contracts';
import { parsePairingCode } from './src/utils/pairing';

const FADE_MS = 200;

function startLocalIfEligible(id: string): void {
  if (!canGenerateHere) return;
  void generateDeviceSpace(id, true).catch(() => showToast('原片已保存，可稍后在手机上生成空间'));
}

/** Fades its content in on mount and out before unmounting (keeps the last children meanwhile). */
function FadeOverlay({ visible, children }: { visible: boolean; children: ReactNode }): JSX.Element | null {
  const opacity = useRef(new Animated.Value(0)).current;
  const [mounted, setMounted] = useState(visible);
  const lastChildren = useRef<ReactNode>(children);
  if (visible) lastChildren.current = children;

  useEffect(() => {
    if (visible) {
      setMounted(true);
      Animated.timing(opacity, { toValue: 1, duration: FADE_MS, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
      return;
    }
    Animated.timing(opacity, { toValue: 0, duration: FADE_MS - 20, easing: Easing.in(Easing.quad), useNativeDriver: true }).start(
      ({ finished }) => {
        if (finished) {
          setMounted(false);
          lastChildren.current = null;
        }
      },
    );
  }, [opacity, visible]);

  if (!mounted && !visible) return null;
  return (
    <Animated.View pointerEvents={visible ? 'auto' : 'none'} style={[StyleSheet.absoluteFill, { opacity }]}>
      {visible ? children : lastChildren.current}
    </Animated.View>
  );
}

function Shell(): JSX.Element {
  const [booted, setBooted] = useState(false);
  const [splashDone, setSplashDone] = useState(false);
  const [tab, setTab] = useState<TabKey>('spaces');
  const [capturing, setCapturing] = useState(false);
  const [viewerSpaceId, setViewerSpaceId] = useState<string | null>(null);
  const [scanRequest, setScanRequest] = useState(0);

  const [captureId, setCaptureId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importingRef = useRef(false);
  const [pendingLink, setPendingLink] = useState<string | null>(null);
  const node = useStore(nodeStore, s => ({ id: s.creds?.nodeId, connection: s.connection }));
  const uploadsBusy = useStore(uploadStore, s => s.tasks.some(t => !!node.id && t.nodeId === node.id && isTransferring(t)));
  const originalExists = useStore(uploadStore, s => !captureId || s.tasks.some(t => t.id === captureId));
  const jobsBusy = useStore(syncStore, s => s.jobs.some(j => ACTIVE_JOB_STATES.includes(j.status)));
  const deviceActiveId = useStore(deviceStore, s => s.activeId);
  const immersive = capturing || viewerSpaceId !== null;
  const busyScreen = immersive || !!captureId;

  useEffect(() => {
    let mounted = true;
    bootstrap()
      .then(async () => {
        if (!mounted) return;
        setBooted(true);
        importingRef.current = true;
        setImporting(true);
        try {
          const recovered = await recoverPendingVideoImport();
          if (mounted && recovered) setCaptureId(recovered.id);
        } catch (e) {
          if (mounted) showToast('请重新选择要导入的视频', { tone: 'warn', detail: e instanceof Error ? e.message : null });
        }
      })
      .catch((e: unknown) => {
        if (mounted) showToast('部分本地服务启动失败', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
      })
      .finally(() => {
        if (mounted) {
          importingRef.current = false;
          setImporting(false);
          setBooted(true);
        }
      });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (!originalExists) setCaptureId(null);
  }, [originalExists]);

  // ---- keepspace://pair deep links -------------------------------------------------------
  const handlePairLink = useCallback((url: string) => {
    const parsed = parsePairingCode(url);
    if (!parsed) {
      if (/^keepspace:\/\/pair/i.test(url)) showToast('配对链接无效', { tone: 'warn', detail: '请在节点上重新生成配对二维码' });
      return;
    }
    setTab('node');
    showToast(`正在连接 ${parsed.nodeName ?? '电脑节点'}…`, { detail: parsed.url, durationMs: 3200 });
    testAndSaveConnection(parsed.url, parsed.token, parsed.endpoints)
      .then((info) => {
        showToast(`已连接 ${info.node_name}`, {
          tone: 'success',
          detail: info.available_engines.some(e => e === 'brush' || e === 'gsplat')
            ? '在原片中选择这台电脑即可生成空间' : '此设备暂时只能体验演示，个人录像仍在手机上',
          durationMs: 3600,
        });
        void syncAll();
      })
      .catch((e: unknown) => {
        const err = toApiError(e);
        console.warn('[pair] deep-link connect failed', err.code, err.status, err.message);
        const detail = err.isNetwork
          ? '未能连上电脑：请确认手机与电脑在同一 Wi-Fi，或已开启远程连接'
          : err.code === 'ERR_UNAUTHORIZED' || err.status === 401
            ? '配对码无效或已过期，请在电脑上重新生成配对码'
            : err.code === 'ERR_RATE_LIMITED' || err.status === 429
              ? '尝试过于频繁，请稍后再试'
              : err.message || '连接失败，请检查地址与配对码';
        showToast('配对失败', { tone: 'error', detail });
      });
  }, []);

  // Park pairing links until the user is back in the gallery. In particular, never unmount
  // the camera or switch computers while a recording is being saved.
  useEffect(() => {
    let alive = true;
    let warmLinkReceived = false;
    const sub = Linking.addEventListener('url', ({ url }) => {
      warmLinkReceived = true;
      setPendingLink(url);
    });
    void Linking.getInitialURL().then(url => {
      if (alive && url && !warmLinkReceived) setPendingLink(url);
    }).catch(() => undefined);
    return () => { alive = false; sub.remove(); };
  }, []);

  useEffect(() => {
    if (!booted || busyScreen || importing || !pendingLink) return;
    setPendingLink(null);
    handlePairLink(pendingLink);
  }, [booted, busyScreen, importing, pendingLink, handlePairLink]);

  // Android back: overlays (viewer / capture) register their own handlers; here only Node -> Spaces.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (busyScreen) return false;
      if (importing) return true;
      if (tab === 'node') {
        setTab('spaces');
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [busyScreen, importing, tab]);

  const openSpace = useCallback((id: string) => {
    setCaptureId(null);
    setViewerSpaceId(id);
  }, []);
  const closeViewer = useCallback(() => setViewerSpaceId(null), []);
  const openNode = useCallback(() => setTab('node'), []);
  const openPairing = useCallback(() => {
    setCaptureId(null);
    setTab('node');
    if (!pendingLink) setScanRequest(n => n + 1);
  }, [pendingLink]);
  const startCapture = useCallback(() => {
    if (!importingRef.current) setCapturing(true);
  }, []);
  const closeCapture = useCallback(() => setCapturing(false), []);
  const closeOriginal = useCallback(() => setCaptureId(null), []);
  const openOriginal = useCallback((id: string) => {
    if (!importingRef.current) setCaptureId(id);
  }, []);
  const queued = useCallback((id?: string) => {
    setCapturing(false);
    setTab('spaces');
    if (id) {
      setCaptureId(id);
      startLocalIfEligible(id);
    }
  }, []);
  const importOriginal = useCallback(() => {
    if (importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    void importVideo()
      .then(task => {
        if (task) {
          setTab('spaces');
          setCaptureId(task.id);
          startLocalIfEligible(task.id);
        }
      })
      .catch((e: unknown) => showToast('导入未完成', {
        tone: 'warn', detail: e instanceof Error ? e.message : '请检查视频格式和可用空间',
      }))
      .finally(() => {
        importingRef.current = false;
        setImporting(false);
      });
  }, []);
  const finishSplash = useCallback(() => setSplashDone(true), []);
  const busy = uploadsBusy || jobsBusy || !!deviceActiveId;

  return (
    <View style={styles.root}>
      <StatusBar style={splashDone ? (immersive ? 'light' : 'dark') : 'dark'} />

      {booted ? (
        <>
          <View style={[styles.fill, tab !== 'spaces' && styles.hidden]}>
            <SpacesScreen
              active={tab === 'spaces' && !busyScreen}
              onOpenSpace={openSpace}
              onOpenNode={openNode}
              onPair={openPairing}
              onOpenCapture={openOriginal}
              onImport={importOriginal}
              importing={importing}
              onCapture={startCapture}
            />
          </View>
          <View style={[styles.fill, tab !== 'node' && styles.hidden]}>
            <NodeSettingsScreen active={tab === 'node' && !busyScreen} scanRequest={scanRequest} />
          </View>

          {!busyScreen ? (
            <FloatingTabBar
              active={tab}
              onChange={setTab}
              onCapture={startCapture}
              spacesBadge={busy && tab !== 'spaces'}
              nodeBadge={node.connection === 'offline' && uploadsBusy}
            />
          ) : null}

          <FadeOverlay visible={capturing}>
            <CaptureScreen onClose={closeCapture} onQueued={queued} />
          </FadeOverlay>

          <CaptureDetail
            taskId={captureId}
            onClose={closeOriginal}
            onPair={openPairing}
            canRemove={captureId !== deviceActiveId}
            renderLocalAction={task => <LocalGeneration task={task} onOpenSpace={openSpace} />}
          />

          <FadeOverlay visible={viewerSpaceId !== null}>
            {viewerSpaceId ? <SpaceViewerScreen key={viewerSpaceId} spaceId={viewerSpaceId} onClose={closeViewer} /> : null}
          </FadeOverlay>
        </>
      ) : null}

      {/* Top-most until it fades out; the tabs above mount underneath as soon as boot finishes. */}
      {!splashDone ? <LaunchSplash ready={booted} onFinished={finishSplash} /> : null}

      <ToastHost />
    </View>
  );
}

export default function App(): JSX.Element {
  return (
    <GestureHandlerRootView style={styles.fill}>
      <SafeAreaProvider>
        <Shell />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.paper },
  fill: { flex: 1 },
  hidden: { display: 'none' },
});
