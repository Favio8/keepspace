/**
 * Screen 1 · 相册主页 (Spaces).
 * Reads straight from the phone Vault mirror, so the gallery is fully usable in Airplane Mode
 * with zero error popups (AC-06). Pull-to-refresh = push dirty pin edits + pull new spaces.
 *
 * Pairing is optional. Originals, on-device spaces, imported memories and
 * cached remote albums remain accessible regardless of the active computer.
 */
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Modal,
  Animated,
  Easing,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ListRenderItem,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { GalleryCard } from '../components/GalleryCard';
import { FirstSpace } from '../components/FirstSpace';
import { CaptureShelf } from '../components/CaptureShelf';
import { OfflineNotes } from '../components/OfflineNotes';
import { useTabBarClearance } from '../components/FloatingTabBar';
import { NodeStatusBadge } from '../components/NodeStatusBadge';
import { QueueSection } from '../components/QueueSection';
import { showToast } from '../components/Toast';
import { useGyroTilt } from '../hooks/useGyroTilt';
import { toApiError } from '../services/apiClient';
import { checkNode, getClient, isOnline, nodeStore, prefsStore } from '../services/nodeService';
import {
  bumpVault,
  createCancelHandle,
  downloadSpace,
  filterGallery,
  isDownloadCancelled,
  loadGallery,
  pollJobs,
  syncAll,
  syncStore,
  type CancelHandle,
} from '../services/syncService';
import { renameSpace } from '../services/pinService';
import { shareSpace } from '../services/shareSpace';
import { reconcileDeviceSpaces } from '../services/deviceReconstruction';
import { uploadStore } from '../services/uploadQueue';
import { useStore } from '../state/store';
import { dirtySpaceIds } from '../storage/database';
import { colors, radius, spacing, TOUCH_MIN, type } from '../theme/tokens';
import { ACTIVE_JOB_STATES, type Manifest } from '../types/contracts';
import type { GalleryItem } from '../types/local';

export interface SpacesScreenProps {
  active: boolean;
  onOpenSpace: (spaceId: string) => void;
  onOpenNode: () => void;
  /** Node tab + QR scanner straight away (onboarding / "去配对"). */
  onPair: () => void;
  onOpenCapture: (id: string) => void;
  onImport: () => void;
  importing: boolean;
  onCapture: () => void;
}

const H_PAD = spacing.lg;
const GAP = spacing.md;
/** Honor Pad V9 landscape is ~1400 dp wide: keep the grid a comfortable gallery width. */
const MAX_CONTENT_W = 1120;

export function SpacesScreen({
  active, onOpenSpace, onOpenNode, onPair, onCapture, onOpenCapture, onImport, importing,
}: SpacesScreenProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const clearance = useTabBarClearance();
  const node = useStore(nodeStore, (s) => ({
    creds: s.creds,
    connection: s.connection,
    activeKind: s.activeKind,
    mock: s.health?.mock_mode ?? s.pairing?.mock_mode ?? false,
    nodeName: s.creds?.nodeName ?? s.pairing?.node_name ?? null,
  }));
  const gyro = useStore(prefsStore, (s) => s.gyroParallax);
  const sync = useStore(syncStore, (s) => ({
    vaultVersion: s.vaultVersion,
    remote: s.remote,
    jobs: s.jobs,
    downloading: s.downloading,
    deferred: s.deferredSplatBytes,
  }));
  const tasks = useStore(uploadStore, (s) => s.tasks);

  const [allItems, setAllItems] = useState<GalleryItem[]>([]);
  const [notes, setNotes] = useState<Manifest | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<GalleryItem | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const manage = useCallback((item: GalleryItem) => {
    if (!item.manifest) { showToast('请先下载此空间'); return; }
    const message = item.cached ?
      '分享包包含当前模型、笔记、环境音和照片，不包含原片和空间定位坐标。照片本身可能含位置。完整备份请前往设置。' :
      '此空间尚未保存 3D 模型。可以查看本机笔记与照片。';
    Alert.alert(item.title, message, [
      {text: '取消', style: 'cancel'},
      {text: '重命名', onPress: () => { setNewTitle(item.title); setEditing(item); }},
      item.cached ? {text: item.manifest.publication === 'preview' ? '分享预览版' : '分享副本', onPress: () => void shareSpace(item.id).catch(e =>
        showToast('导出失败', {tone:'warn',detail: String(e)}))} : { text: '查看记忆', onPress: () => setNotes(item.manifest) },
    ]);
  }, []);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  /** Stays true during the close animation so the box can fade out before unmounting. */
  const [searchMounted, setSearchMounted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dl, setDl] = useState<{ id: string; progress: number | null } | null>(null);
  const [headerH, setHeaderH] = useState(0);
  const [scrolling, setScrolling] = useState(false);
  const scrollEndTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchAnim = useRef(new Animated.Value(0)).current;
  const inputRef = useRef<TextInput>(null);
  /** Synchronous guard for the on-demand download (state is too slow for double taps). */
  const openingRef = useRef<{ id: string; cancel: CancelHandle } | null>(null);
  const onOpenSpaceRef = useRef(onOpenSpace);
  onOpenSpaceRef.current = onOpenSpace;

  useEffect(() => {
    return () => {
      if (scrollEndTimer.current) clearTimeout(scrollEndTimer.current);
    };
  }, []);

  const onScrollStart = useCallback(() => {
    if (scrollEndTimer.current) {
      clearTimeout(scrollEndTimer.current);
      scrollEndTimer.current = null;
    }
    setScrolling(true);
  }, []);

  const onScrollFinish = useCallback(() => {
    if (scrollEndTimer.current) clearTimeout(scrollEndTimer.current);
    scrollEndTimer.current = setTimeout(() => {
      scrollEndTimer.current = null;
      setScrolling(false);
    }, 120);
  }, []);

  const tilt = useGyroTilt(gyro && active, 6, scrolling);
  const contentW = Math.min(width, MAX_CONTENT_W);
  // Phone: 2 columns. Honor Pad V9 portrait (~920 dp): 3. Landscape on the kickstand: 4.
  const numColumns = contentW >= 960 ? 4 : contentW >= 600 ? 3 : 2;
  const hPad = contentW >= 600 ? spacing.xl : H_PAD;
  const sidePad = Math.max(hPad, Math.floor((width - contentW) / 2) + hPad);
  const gap = contentW >= 600 ? spacing.lg : GAP;
  const cardWidth = Math.floor((contentW - hPad * 2 - gap * (numColumns - 1)) / numColumns);
  const rowH = Math.round((cardWidth * 4) / 3) + gap;
  const online = node.connection === 'online';
  const paired = node.creds !== null;
  const headers = useMemo(() => getClient()?.authHeaders(), [node.creds]);

  // Rebuild cards whenever local Vault content, the remote list, deferred sizes, or endpoint URL change.
  useEffect(() => {
    let alive = true;
    loadGallery()
      .then((next) => {
        if (alive) {
          setAllItems(next);
          reconcileDeviceSpaces(next);
        }
      })
      .catch(() => {
        // Vault unreadable is not user-actionable; keep the previous list.
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [sync.vaultVersion, sync.remote, sync.deferred, node.creds?.baseUrl, node.creds?.nodeId]);

  const items = useMemo(() => filterGallery(allItems, query), [allItems, query]);

  useEffect(() => {
    if (searchOpen) setSearchMounted(true);
    Animated.timing(searchAnim, {
      toValue: searchOpen ? 1 : 0,
      duration: searchOpen ? 220 : 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && !searchOpen) setSearchMounted(false);
    });
    if (!searchOpen) return;
    const t = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, [searchAnim, searchOpen]);

  const toggleSearch = (): void => {
    if (searchOpen) {
      setQuery('');
      Keyboard.dismiss();
    }
    setSearchOpen((v) => !v);
  };

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (!nodeStore.get().creds) {
        bumpVault();
        return;
      }
      await checkNode();
      if (!isOnline()) {
        showToast('电脑离线 · 已展示本地缓存', { detail: '修改会在连上电脑后自动同步' });
        return;
      }
      await Promise.all([syncAll(true), pollJobs()]);
      const err = syncStore.get().lastError;
      if (err) {
        console.warn('[sync] partial failure', err);
        showToast('部分空间未能同步', { tone: 'warn', detail: err.split('\n')[0] });
        return;
      }
      const client = getClient();
      const pending = await dirtySpaceIds();
      if (!client || !isOnline()) return;
      if ([...pending].some((id) => client.owns(id))) {
        showToast('还有待同步的修改', { detail: '请查看卡片标记和锚点列表中的待处理草稿' });
      } else {
        showToast('已同步', { tone: 'success', detail: `${syncStore.get().remote.length} 个空间 · 离线缓存已更新` });
      }
    } catch {
      showToast('暂时无法确认同步结果', { tone: 'warn', detail: '请稍后重新检查' });
    } finally {
      setRefreshing(false);
    }
  }, []);

  /** Stable for memo(GalleryCard): all mutable inputs are read through refs. */
  const openItem = useCallback(function open(item: GalleryItem, update = false) {
    const current = openingRef.current;
    if (current) {
      // Second tap on the downloading card cancels; taps on other cards wait their turn.
      if (current.id === item.id) current.cancel.cancel();
      return;
    }
    if (item.manifest && (item.cached || item.rollback) && !update && item.updateAvailable && isOnline()) {
      Alert.alert(item.rollback ? '电脑已恢复到较早版本' : '有新版本可下载',
        item.rollback ? '使用电脑版本会替换本地缓存。请先导出需要保留的版本。' :
          '下载完成前会保留本机的模型和锚点。', [
          {text:'取消',style:'cancel'},
          ...(item.cached ? [{text:'打开本机版本',onPress:()=>onOpenSpaceRef.current(item.id)}] : []),
          {text:'使用电脑版本',onPress:()=>open(item,true)},
        ]);
      return;
    }
    if (item.manifest && item.cached && !update) {
      onOpenSpaceRef.current(item.id);
      return;
    }
    const c = getClient();
    if (!c || !isOnline() || !c.owns(item.id)) {
      if (item.manifest) setNotes(item.manifest);
      else showToast('尚未下载此空间', { detail: '连接原计算设备后可下载模型' });
      return;
    }
    const cancel = createCancelHandle();
    openingRef.current = { id: item.id, cancel };
    setDl({ id: item.id, progress: null });
    let lastPct = -1;
    downloadSpace(c, item.id, {
      force: !!item.rollback && update,
      splat: 'always',
      cancel,
      onProgress: (p) => {
        if (p.fraction === null) return;
        const pct = Math.floor(p.fraction * 100);
        if (pct === lastPct) return;
        lastPct = pct;
        setDl({ id: item.id, progress: p.fraction });
      },
    })
      .then(() => {
        bumpVault();
        if (!cancel.cancelled) onOpenSpaceRef.current(item.id);
      })
      .catch((e: unknown) => {
        if (isDownloadCancelled(e)) showToast('已取消下载', { detail: item.title });
        else {
          console.warn('[gallery] download failed', toApiError(e).code, toApiError(e).message);
          showToast('下载空间失败', { tone: 'warn', detail: toApiError(e).message });
        }
      })
      .finally(() => {
        openingRef.current = null;
        setDl(null);
      });
  }, []);

  const originals = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter(t => t.status !== 'cancelled' && (!q || t.title.toLowerCase().includes(q) ||
      t.location?.name?.toLowerCase().includes(q) || t.capturedAt.slice(0, 10).includes(q)));
  }, [tasks, query]);
  const activeUploads = useMemo(() => tasks.filter(t =>
    !['cancelled', 'local', 'archived'].includes(t.status) && !!t.nodeId && t.nodeId === node.creds?.nodeId,
  ), [tasks, node.creds]);
  const hasQueue = activeUploads.length > 0 ||
    sync.jobs.some(j => ACTIVE_JOB_STATES.includes(j.status) || j.status === 'FAILED');
  const cachedCount = useMemo(() => allItems.filter(i => i.cached).length, [allItems]);
  const showOnboarding = loaded && !allItems.length && !tasks.length && !query && !hasQueue;
  const subtitle = showOnboarding ? '我的空间相册' :
    `${cachedCount} 个本机空间 · ${tasks.length} 段原片`;
  const onHeaderLayout = useCallback((e: LayoutChangeEvent) => {
    const h = Math.round(e.nativeEvent.layout.height);
    setHeaderH((prev) => (prev === h ? prev : h));
  }, []);

  const header = (
    <View onLayout={onHeaderLayout}>
      <CaptureShelf tasks={originals} onOpenCapture={onOpenCapture} />
      {!query && <QueueSection
        tasks={activeUploads}
        onOpenCapture={onOpenCapture}
        jobs={sync.jobs}
        online={online}
        paired={paired}
        onPair={onPair}
        onRecapture={onCapture}
        onOpenNode={onOpenNode}
      />}
      {showOnboarding || !items.length ? null : (
        <View style={styles.galleryHead}>
          <Text style={styles.galleryTitle} numberOfLines={1}>
            {query ? `搜索 “${query}”` : '我的空间'}
          </Text>
          <Text style={styles.galleryCount}>{items.length}</Text>
        </View>
      )}
    </View>
  );

  const empty = !loaded || (query && originals.length > 0) ? null : query ? (
    <View style={styles.empty}>
      <Ionicons name="search-outline" size={28} color={colors.stoneLight} />
      <Text style={styles.emptyTitle}>没有匹配的空间</Text>
      <Text style={styles.emptyBody}>试试按地点或日期搜索</Text>
    </View>
  ) : showOnboarding ? (
    <FirstSpace onCapture={onCapture} onOpenSpace={onOpenSpace} onImport={onImport} importing={importing} />
  ) : tasks.length ? (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle}>还没有生成空间</Text>
      <Text style={styles.emptyBody}>点开上方原片，就能查看进度、重新生成或导出视频。</Text>
    </View>
  ) : null;
  const tiltValue = gyro ? tilt : null;
  const renderItem = useCallback<ListRenderItem<GalleryItem>>(
    ({ item }) => {
      const mine = dl?.id === item.id;
      return (
        <GalleryCard
          item={item}
          width={cardWidth}
          tilt={tiltValue}
          downloading={mine || sync.downloading.has(item.id)}
          progress={mine && dl ? dl.progress : null}
          headers={headers}
          online={online}
          onManage={manage}
          onPress={openItem}
        />
      );
    },
    [cardWidth, dl, headers, online, manage, openItem, sync.downloading, tiltValue],
  );

  const getItemLayout = useCallback(
    (_: ArrayLike<GalleryItem> | null | undefined, index: number) => ({ length: rowH, offset: headerH + rowH * index, index }),
    [headerH, rowH],
  );

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={[styles.topBar, { paddingHorizontal: hPad, width: contentW }]}>
        {searchMounted ? (
          <Animated.View
            style={[
              styles.searchBox,
              {
                opacity: searchAnim,
                transform: [{ translateX: searchAnim.interpolate({ inputRange: [0, 1], outputRange: [24, 0] }) }],
              },
            ]}
          >
            <Ionicons name="search" size={16} color={colors.stone} />
            <TextInput
              ref={inputRef}
              value={query}
              onChangeText={setQuery}
              placeholder="搜索标题、地点或日期"
              placeholderTextColor={colors.stoneLight}
              style={styles.searchInput}
              returnKeyType="search"
              onSubmitEditing={() => Keyboard.dismiss()}
            />
          </Animated.View>
        ) : (
          <View style={styles.brandWrap}>
            <Text style={styles.brand} numberOfLines={1}>
              KeepSpace
            </Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          </View>
        )}
        <View style={styles.topActions}>
          {!searchMounted && paired && width >= 430 ? (
            <NodeStatusBadge
              connection={node.connection}
              activeKind={node.activeKind}
              mockMode={node.mock}
              nodeName={node.nodeName}
              onPress={onOpenNode}
              style={width < 400 ? styles.badgeNarrow : null}
            />
          ) : null}
          {!searchMounted && !showOnboarding && <Pressable
            onPress={onImport} disabled={importing}
            style={({ pressed }) => [styles.iconBtn, (pressed || importing) && styles.pressed]}
            hitSlop={4} accessibilityLabel="导入视频" accessibilityRole="button">
            <Ionicons name={importing ? 'hourglass-outline' : 'add-outline'} size={22} color={colors.ink} />
          </Pressable>}
          {!showOnboarding && <Pressable
            onPress={toggleSearch}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={searchOpen ? '关闭搜索' : '搜索'}
          >
            <Ionicons name={searchOpen ? 'close' : 'search'} size={18} color={colors.ink} />
          </Pressable>}
        </View>
      </View>

      {notes && <OfflineNotes manifest={notes} onClose={() => setNotes(null)}
        onOriginal={notes.local_capture_id && tasks.some(t => t.id === notes.local_capture_id)
          ? () => { setNotes(null); onOpenCapture(notes.local_capture_id!); } : undefined} />}
      <Modal transparent animationType="fade" visible={!!editing} onRequestClose={() => setEditing(null)}>
        <View style={styles.modalShade}>
          <View style={styles.modalForm}>
            <Text style={type.title}>重命名空间</Text>
            <TextInput style={styles.titleField} value={newTitle} onChangeText={setNewTitle}
              maxLength={60} autoFocus selectTextOnFocus accessibilityLabel="空间标题" />
            <View style={styles.topActions}>
              <Pressable style={styles.iconBtn} onPress={() => setEditing(null)}><Text>取消</Text></Pressable>
              <Pressable style={styles.emptyCta} onPress={() => {
                if (editing) void renameSpace(editing.id, newTitle, editing.title).then(() => setEditing(null),
                  e => Alert.alert('保存失败', String(e)));
              }}><Text style={styles.emptyCtaText}>保存</Text></Pressable>
            </View>
          </View>
        </View>
      </Modal>
      <FlatList
        key={numColumns}
        data={items}
        keyExtractor={(i) => i.id}
        numColumns={numColumns}
        columnWrapperStyle={[styles.row, { gap, marginBottom: gap }]}
        contentContainerStyle={[styles.content, { paddingHorizontal: sidePad, paddingBottom: clearance }]}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        getItemLayout={getItemLayout}
        windowSize={5}
        maxToRenderPerBatch={8}
        initialNumToRender={numColumns * 3}
        removeClippedSubviews={Platform.OS === 'android' && !hasQueue && !originals.length}
        onScrollBeginDrag={onScrollStart}
        onMomentumScrollBegin={onScrollStart}
        onScrollEndDrag={onScrollFinish}
        onMomentumScrollEnd={onScrollFinish}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            colors={[colors.amber]}
            tintColor={colors.amber}
            progressBackgroundColor={colors.card}
          />
        }
        renderItem={renderItem}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  modalShade: {flex:1, backgroundColor:'rgba(0,0,0,0.42)', alignItems:'center',justifyContent:'center',padding:24},
  modalForm: {width:'100%',maxWidth:420,padding:22,backgroundColor:colors.card,borderRadius:radius.lg,gap:16},
  titleField: {...type.body,borderBottomWidth:1,borderColor:colors.border,minHeight:44},
  root: { flex: 1, backgroundColor: colors.paper },
  pressed: { opacity: 0.88, transform: [{ scale: 0.97 }] },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    paddingHorizontal: H_PAD,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    gap: spacing.sm,
    minHeight: 72,
  },
  brandWrap: { flex: 1, minWidth: 0 },
  brand: { ...type.display },
  subtitle: { ...type.caption, marginTop: 2 },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: TOUCH_MIN,
    borderRadius: radius.pill,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    overflow: 'hidden',
  },
  searchInput: { flex: 1, fontSize: 15, color: colors.ink, paddingVertical: 0 },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1, minWidth: 0 },
  badgeNarrow: { maxWidth: 132 },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  content: { paddingHorizontal: H_PAD },
  row: { gap: GAP, marginBottom: GAP },
  galleryHead: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm, marginBottom: spacing.md },
  galleryTitle: { fontSize: 13, fontWeight: '700', color: colors.ink, letterSpacing: 0.4, flexShrink: 1 },
  galleryCount: { fontSize: 12, color: colors.stoneLight },
  empty: {
    alignItems: 'center',
    paddingVertical: spacing.xxl * 1.5,
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  emptyTitle: { ...type.title },
  emptyBody: { ...type.caption, fontSize: 13, textAlign: 'center', lineHeight: 19 },
  emptyCta: {
    marginTop: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.amber,
    paddingHorizontal: spacing.xl,
    height: TOUCH_MIN,
    borderRadius: radius.pill,
  },
  emptyCtaText: { fontSize: 15, fontWeight: '700', color: colors.white },
});
