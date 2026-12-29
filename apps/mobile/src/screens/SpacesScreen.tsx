/**
 * Screen 1 · 相册主页 (Spaces).
 * Reads straight from the phone Vault mirror, so the gallery is fully usable in Airplane Mode
 * with zero error popups (AC-06). Pull-to-refresh = push dirty pin edits + pull new spaces.
 *
 * First launch (no node paired, no spaces): a 2-step welcome (pair the computer node, then
 * capture) instead of a dead-end "capture" button. Search filters in memory (no disk I/O per
 * keystroke). Cards are memoized with stable callbacks; tapping a cloud-only card downloads it
 * with live % and a second tap cancels.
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
import { uploadStore } from '../services/uploadQueue';
import { useStore } from '../state/store';
import { dirtySpaceIds } from '../storage/database';
import { colors, mono, radius, spacing, TOUCH_MIN, type } from '../theme/tokens';
import { ACTIVE_JOB_STATES } from '../types/contracts';
import type { GalleryItem } from '../types/local';

export interface SpacesScreenProps {
  active: boolean;
  onOpenSpace: (spaceId: string) => void;
  onOpenNode: () => void;
  /** Node tab + QR scanner straight away (onboarding / "去配对"). */
  onPair: () => void;
  onCapture: () => void;
}

const H_PAD = spacing.lg;
const GAP = spacing.md;
/** Honor Pad V9 landscape is ~1400 dp wide: keep the grid a comfortable gallery width. */
const MAX_CONTENT_W = 1120;

function OnboardingStep({
  n,
  title,
  body,
  icon,
  label,
  primary,
  onPress,
}: {
  n: number;
  title: string;
  body: string;
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  primary?: boolean;
  onPress: () => void;
}): JSX.Element {
  return (
    <View style={styles.step}>
      <View style={[styles.stepIndex, primary && styles.stepIndexOn]}>
        <Text style={[styles.stepIndexText, primary && styles.stepIndexTextOn]}>{n}</Text>
      </View>
      <View style={styles.stepText}>
        <Text style={styles.stepTitle}>{title}</Text>
        <Text style={styles.stepBody}>{body}</Text>
        <Pressable
          onPress={onPress}
          style={({ pressed }) => [primary ? styles.stepCta : styles.stepCtaGhost, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={title}
        >
          <Ionicons name={icon} size={16} color={primary ? colors.white : colors.amber} />
          <Text style={primary ? styles.stepCtaText : styles.stepCtaGhostText}>{label}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function SpacesScreen({ active, onOpenSpace, onOpenNode, onPair, onCapture }: SpacesScreenProps): JSX.Element {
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
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState<GalleryItem | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const manage = useCallback((item: GalleryItem) => {
    if (!item.manifest) { showToast('请先下载此空间'); return; }
    Alert.alert(item.title, '分享包包含模型、文字、环境音及照片。排除原片和空间定位坐标，照片本身可能包含位置。', [
      {text: '取消', style: 'cancel'},
      {text: '重命名', onPress: () => { setNewTitle(item.title); setEditing(item); }},
      {text: '导出 ZIP', onPress: () => void shareSpace(item.id).catch(e =>
        showToast('导出失败', {tone:'warn',detail: String(e)}))},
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
        if (alive) setAllItems(next);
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
  }, [sync.vaultVersion, sync.remote, sync.deferred, node.creds?.baseUrl]);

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
        showToast('尚未配对电脑', { detail: '正在展示手机本地缓存的空间' });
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
    if (!c || !isOnline()) {
      showToast('该空间尚未缓存到手机', { detail: '连接电脑后点击即可下载并离线保存' });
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
          showToast('下载空间失败', { tone: 'warn', detail: '请检查与电脑的连接后重试' });
        }
      })
      .finally(() => {
        openingRef.current = null;
        setDl(null);
      });
  }, []);

  const activeUploads = useMemo(() => tasks.filter((t) => t.status !== 'cancelled' && (!node.creds || !t.nodeId || t.nodeId === node.creds.nodeId)), [tasks, node.creds]);
  const hasQueue = useMemo(
    () =>
      activeUploads.length > 0 ||
      sync.jobs.some((j) => ACTIVE_JOB_STATES.includes(j.status) || j.status === 'FAILED'),
    [activeUploads.length, sync.jobs],
  );
  const cachedCount = useMemo(() => allItems.filter((i) => i.cached).length, [allItems]);
  const subtitle = !paired
    ? `本地 · ${cachedCount} 个离线空间`
    : online
      ? `${allItems.length} 个空间 · ${cachedCount} 个已离线缓存`
      : `离线模式 · ${allItems.length} 个空间中有 ${cachedCount} 个可打开`;
  const showOnboarding = loaded && !paired && allItems.length === 0 && !query;

  const onHeaderLayout = useCallback((e: LayoutChangeEvent) => {
    const h = Math.round(e.nativeEvent.layout.height);
    setHeaderH((prev) => (prev === h ? prev : h));
  }, []);

  const header = (
    <View onLayout={onHeaderLayout}>
      <QueueSection
        tasks={activeUploads}
        jobs={sync.jobs}
        online={online}
        paired={paired}
        onPair={onPair}
        onRecapture={onCapture}
        onOpenNode={onOpenNode}
      />
      {showOnboarding ? null : (
        <View style={styles.galleryHead}>
          <Text style={styles.galleryTitle} numberOfLines={1}>
            {query ? `搜索 “${query}”` : '我的空间'}
          </Text>
          <Text style={styles.galleryCount}>{items.length}</Text>
        </View>
      )}
    </View>
  );

  const empty = !loaded ? null : query ? (
    <View style={styles.empty}>
      <Ionicons name="search-outline" size={28} color={colors.stoneLight} />
      <Text style={styles.emptyTitle}>没有匹配的空间</Text>
      <Text style={styles.emptyBody}>试试按地点或日期搜索</Text>
    </View>
  ) : showOnboarding ? (
    <View style={styles.onboard}>
      <View style={styles.emptyIcon}>
        <Ionicons name="cube-outline" size={30} color={colors.amber} />
      </View>
      <Text style={styles.onboardTitle}>欢迎来到 KeepSpace</Text>
      <Text style={styles.onboardBody}>把房间、宿舍和旅途里的角落，变成可以走进去回看的 3D 记忆。两步开始：</Text>
      <OnboardingStep
        n={1}
        title="扫码配对电脑节点"
        body="电脑负责把视频重建成 3D 空间，数据只在你的设备之间流动。"
        icon="qr-code-outline"
        label="扫码配对"
        primary
        onPress={onPair}
      />
      <OnboardingStep
        n={2}
        title="环绕拍摄空间"
        body="慢慢绕一圈拍 30–60 秒。还没配对也能先拍，录像会安全保存在手机上。"
        icon="videocam-outline"
        label="去拍摄"
        onPress={onCapture}
      />
    </View>
  ) : (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Ionicons name="cube-outline" size={30} color={colors.amber} />
      </View>
      <Text style={styles.emptyTitle}>还没有空间记忆</Text>
      <Text style={styles.emptyBody}>环绕拍摄 30–60 秒，电脑会把它生成可漫游的 3D 空间。</Text>
      <Pressable onPress={onCapture} style={({ pressed }) => [styles.emptyCta, pressed && styles.pressed]} accessibilityRole="button">
        <Ionicons name="videocam" size={16} color={colors.white} />
        <Text style={styles.emptyCtaText}>拍摄第一个空间</Text>
      </Pressable>
    </View>
  );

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
              placeholder="搜索标题或地点"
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
          {!searchMounted ? (
            <NodeStatusBadge
              connection={node.connection}
              activeKind={node.activeKind}
              mockMode={node.mock}
              nodeName={node.nodeName}
              onPress={onOpenNode}
              style={width < 400 ? styles.badgeNarrow : null}
            />
          ) : null}
          <Pressable
            onPress={toggleSearch}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={searchOpen ? '关闭搜索' : '搜索'}
          >
            <Ionicons name={searchOpen ? 'close' : 'search'} size={18} color={colors.ink} />
          </Pressable>
        </View>
      </View>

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
        removeClippedSubviews={Platform.OS === 'android' && !hasQueue}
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
  emptyIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: colors.amberSoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.sm,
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
  onboard: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    alignItems: 'center',
    marginTop: spacing.md,
    padding: spacing.xl,
    gap: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  onboardTitle: { ...type.title, fontSize: 20, lineHeight: 26 },
  onboardBody: { ...type.caption, fontSize: 13, lineHeight: 20, textAlign: 'center', marginBottom: spacing.sm },
  step: {
    flexDirection: 'row',
    alignSelf: 'stretch',
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.md,
    backgroundColor: colors.paper,
  },
  stepIndex: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.inkSoft,
  },
  stepIndexOn: { backgroundColor: colors.amber },
  stepIndexText: { ...mono, fontSize: 13, fontWeight: '700', color: colors.stone },
  stepIndexTextOn: { color: colors.white },
  stepText: { flex: 1, gap: 4 },
  stepTitle: { fontSize: 15, lineHeight: 21, fontWeight: '700', color: colors.ink },
  stepBody: { ...type.caption, fontSize: 12, lineHeight: 18 },
  stepCta: {
    marginTop: spacing.sm,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: TOUCH_MIN,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
  },
  stepCtaText: { fontSize: 15, fontWeight: '700', color: colors.white },
  stepCtaGhost: {
    marginTop: spacing.sm,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: TOUCH_MIN,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.amberMuted,
  },
  stepCtaGhostText: { fontSize: 15, fontWeight: '700', color: colors.amber },
});
