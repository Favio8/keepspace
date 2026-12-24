/**
 * KeepSpace mobile root.
 * GestureHandlerRootView + SafeAreaProvider, one-time service bootstrap, a two-tab shell
 * (相册 / 节点) with a full-screen capture mode and the 3D viewer as an overlay "modal".
 * The viewer is an absolute overlay rather than RN <Modal> so the root ToastHost stays on top.
 * Both immersive overlays fade in / out over ~200 ms.
 *
 * Deep links: `keepspace://pair?url=...&token=...` (cold start via getInitialURL, warm via the
 * 'url' event) switches to the Node tab and runs the same 3 s pairing test as a QR scan.
 */
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, BackHandler, Easing, Linking, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { FloatingTabBar, type TabKey } from './src/components/FloatingTabBar';
import { LaunchSplash } from './src/components/LaunchSplash';
import { showToast, ToastHost } from './src/components/Toast';
import { CaptureScreen } from './src/screens/CaptureScreen';
import { NodeSettingsScreen } from './src/screens/NodeSettingsScreen';
import { SpaceViewerScreen } from './src/screens/SpaceViewerScreen';
import { SpacesScreen } from './src/screens/SpacesScreen';
import { toApiError } from './src/services/apiClient';
import { bootstrap } from './src/services/bootstrap';
import { nodeStore, testAndSaveConnection } from './src/services/nodeService';
import { syncAll, syncStore } from './src/services/syncService';
import { uploadStore } from './src/services/uploadQueue';
import { useStore } from './src/state/store';
import { colors } from './src/theme/tokens';
import { ACTIVE_JOB_STATES } from './src/types/contracts';
import { parsePairingCode } from './src/utils/pairing';

const FADE_MS = 200;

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
  const pendingLink = useRef<string | null>(null);
  const node = useStore(nodeStore, (s) => ({ ready: s.ready, connection: s.connection }));
  const uploadsBusy = useStore(uploadStore, (s) =>
    s.tasks.some((t) => t.status !== 'completed' && t.status !== 'cancelled' && t.status !== 'failed'),
  );
  const jobsBusy = useStore(syncStore, (s) => s.jobs.some((j) => ACTIVE_JOB_STATES.includes(j.status)));

  useEffect(() => {
    bootstrap()
      .catch((e: unknown) => {
        // Local Vault browsing still works without SQLite; surface it once, softly.
        showToast('部分本地服务启动失败', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
      })
      .finally(() => setBooted(true));
  }, []);

  // ---- keepspace://pair deep links -------------------------------------------------------
  const handlePairLink = useCallback((url: string) => {
    const parsed = parsePairingCode(url);
    if (!parsed) {
      if (/^keepspace:\/\/pair/i.test(url)) showToast('配对链接无效', { tone: 'warn', detail: '请在节点上重新生成配对二维码' });
      return;
    }
    setViewerSpaceId(null);
    setCapturing(false);
    setTab('node');
    showToast(`正在连接 ${parsed.nodeName ?? '电脑节点'}…`, { detail: parsed.url, durationMs: 3200 });
    testAndSaveConnection(parsed.url, parsed.token, parsed.endpoints)
      .then((info) => {
        showToast(`已连接 ${info.node_name}`, {
          tone: 'success',
          detail: info.mock_mode ? '当前为演示模式 · 可体验完整流程' : '可以开始同步与生成 3D 空间了',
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

  // Credentials load during bootstrap; a pairing before that would be overwritten by the old ones,
  // so links that arrive early are parked in `pendingLink` until boot finishes.
  const bootedRef = useRef(false);
  const handleRef = useRef(handlePairLink);
  handleRef.current = handlePairLink;

  useEffect(() => {
    const deliver = (url: string): void => {
      if (bootedRef.current) handleRef.current(url);
      else pendingLink.current = url;
    };
    Linking.getInitialURL()
      .then((url) => {
        if (url) deliver(url);
      })
      .catch(() => undefined);
    const sub = Linking.addEventListener('url', ({ url }) => deliver(url));
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!booted) return;
    bootedRef.current = true;
    const url = pendingLink.current;
    pendingLink.current = null;
    if (url) handleRef.current(url);
  }, [booted]);

  // Android back: overlays (viewer / capture) register their own handlers; here only Node -> Spaces.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (viewerSpaceId || capturing) return false;
      if (tab === 'node') {
        setTab('spaces');
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [capturing, tab, viewerSpaceId]);

  const openSpace = useCallback((id: string) => setViewerSpaceId(id), []);
  const closeViewer = useCallback(() => setViewerSpaceId(null), []);
  const openNode = useCallback(() => setTab('node'), []);
  const openPairing = useCallback(() => {
    setTab('node');
    setScanRequest((n) => n + 1);
  }, []);
  const startCapture = useCallback(() => setCapturing(true), []);
  const closeCapture = useCallback(() => setCapturing(false), []);
  const queued = useCallback(() => {
    setCapturing(false);
    setTab('spaces');
  }, []);
  const finishSplash = useCallback(() => setSplashDone(true), []);

  const busy = uploadsBusy || jobsBusy;
  const immersive = capturing || viewerSpaceId !== null;

  return (
    <View style={styles.root}>
      <StatusBar style={splashDone ? (immersive ? 'light' : 'dark') : 'dark'} />

      {booted ? (
        <>
          <View style={[styles.fill, tab !== 'spaces' && styles.hidden]}>
            <SpacesScreen
              active={tab === 'spaces' && !immersive}
              onOpenSpace={openSpace}
              onOpenNode={openNode}
              onPair={openPairing}
              onCapture={startCapture}
            />
          </View>
          <View style={[styles.fill, tab !== 'node' && styles.hidden]}>
            <NodeSettingsScreen active={tab === 'node' && !immersive} scanRequest={scanRequest} />
          </View>

          {!immersive ? (
            <FloatingTabBar
              active={tab}
              onChange={setTab}
              onCapture={startCapture}
              spacesBadge={busy && tab !== 'spaces'}
              nodeBadge={node.ready && (node.connection === 'unpaired' || node.connection === 'offline')}
            />
          ) : null}

          <FadeOverlay visible={capturing}>
            <CaptureScreen onClose={closeCapture} onQueued={queued} />
          </FadeOverlay>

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
