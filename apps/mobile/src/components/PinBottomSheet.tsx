/**
 * Draggable memory-pin bottom sheet (40%–75% of screen height, PanResponder + Animated).
 *  - create : from PIN_PLACED, title + note + up to 5 photos (no raw coordinates on screen)
 *  - view   : from PIN_SELECTED, photo carousel (tap = fullscreen lightbox) + timestamp + diary
 *  - edit   : same form, pre-filled
 *  - list   : every pin in the space
 * Saving goes through pinService (atomic local manifest.json write first, sync afterwards).
 *
 * Motion: the sheet has a fixed height and moves with `transform: translateY` on the native
 * driver; releases spring to the nearest snap point carrying the gesture velocity.
 * Keyboard: Android uses `adjustResize` (the window shrinks above the keyboard), so the sheet is
 * only height-capped there; iOS has no window resize, so the sheet is lifted by the keyboard height.
 */
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  Keyboard,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { deletePin, promoteDraft, savePin } from '../services/pinService';
import { spaceFileUri } from '../storage/localVault';
import { colors, mono, radius, spacing, TOUCH_MIN, type } from '../theme/tokens';
import { MANIFEST_LIMITS, type Manifest, type MemoryPin, type Vec3 } from '../types/contracts';
import { formatDateTime } from '../utils/format';
import { resolveAttachmentRemap } from '../utils/spaceLock';

export type PinSheetState =
  | { kind: 'create'; position: Vec3; frame: string }
  | { kind: 'view'; pinId: string }
  | { kind: 'edit'; pinId: string; opened: MemoryPin; frame: string }
  | { kind: 'list' };

export type PinEditStatus = 'clean' | 'dirty' | 'saving';

export interface PinBottomSheetProps {
  spaceId: string;
  manifest: Manifest;
  state: PinSheetState | null;
  bottomInset: number;
  onClose: () => void;
  onChange: (next: PinSheetState) => void;
  onReposition: (pin: MemoryPin) => void;
  editStatus: MutableRefObject<PinEditStatus>;
  /** Called with the freshly persisted manifest after save / delete. */
  onPersisted: (manifest: Manifest, action: 'saved' | 'deleted') => void;
}

const MIN_FRAC = 0.4;
const MAX_FRAC = 0.75;
/** Tablet ergonomics: the sheet never stretches wider than this (dp) and is centered. */
const SHEET_MAX_W = 600;
/** Gap kept between the sheet's top edge and the status bar when the keyboard is up. */
const KEYBOARD_TOP_GAP = 56;
/** Extra travel below the screen edge when closed, so the top shadow is hidden too. */
const CLOSED_EXTRA = 32;
const SPRING = { stiffness: 280, damping: 30, mass: 1, restDisplacementThreshold: 0.5, restSpeedThreshold: 0.5 } as const;

function photoUri(spaceId: string, p: string): string | null {
  if (p.startsWith('attachments/')) {
    try {
      return spaceFileUri(spaceId, resolveAttachmentRemap(spaceId, p));
    } catch {
      return null;
    }
  }
  return /^(file|content):\/\//.test(p) ? p : null;
}

// ---------------------------------------------------------------------------
// fullscreen photo lightbox (tap to zoom)
// ---------------------------------------------------------------------------

const ZOOM_SCALE = 2.2;

function ZoomablePhoto({
  uri,
  width,
  height,
  onZoomChange,
}: {
  uri: string;
  width: number;
  height: number;
  onZoomChange: (zoomed: boolean) => void;
}): JSX.Element {
  const scale = useRef(new Animated.Value(1)).current;
  const panOffset = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const offsetNow = useRef({ x: 0, y: 0 });
  const dragBase = useRef({ x: 0, y: 0 });
  const [zoomed, setZoomed] = useState(false);
  const zoomedRef = useRef(false);
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;

  const maxPanX = (width * (ZOOM_SCALE - 1)) / 2;
  const maxPanY = (height * (ZOOM_SCALE - 1)) / 2;

  const clampPan = useCallback(
    (x: number, y: number): { x: number; y: number } => ({
      x: Math.max(-maxPanX, Math.min(maxPanX, x)),
      y: Math.max(-maxPanY, Math.min(maxPanY, y)),
    }),
    [maxPanX, maxPanY],
  );

  // Reset pan when dimensions change (rotation) so the image stays centered.
  useEffect(() => {
    offsetNow.current = { x: 0, y: 0 };
    panOffset.setValue({ x: 0, y: 0 });
  }, [height, panOffset, width]);

  const toggle = useCallback((): void => {
    const next = !zoomedRef.current;
    zoomedRef.current = next;
    setZoomed(next);
    onZoomChangeRef.current(next);
    if (!next) {
      offsetNow.current = { x: 0, y: 0 };
      Animated.parallel([
        Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 18, bounciness: 4 }),
        Animated.spring(panOffset, { toValue: { x: 0, y: 0 }, useNativeDriver: true, speed: 18, bounciness: 4 }),
      ]).start();
    } else {
      Animated.spring(scale, { toValue: ZOOM_SCALE, useNativeDriver: true, speed: 18, bounciness: 4 }).start();
    }
  }, [panOffset, scale]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // Claim gestures only while zoomed in so horizontal ScrollView paging works normally at 1x.
        onStartShouldSetPanResponder: () => zoomedRef.current,
        onMoveShouldSetPanResponder: (_, g) => zoomedRef.current && (Math.abs(g.dx) > 4 || Math.abs(g.dy) > 4),
        onPanResponderGrant: () => {
          panOffset.stopAnimation();
          dragBase.current = { ...offsetNow.current };
        },
        onPanResponderMove: (_, g) => {
          if (!zoomedRef.current) return;
          const next = clampPan(dragBase.current.x + g.dx, dragBase.current.y + g.dy);
          offsetNow.current = next;
          panOffset.setValue(next);
        },
        onPanResponderRelease: (_, g) => {
          if (Math.hypot(g.dx, g.dy) < 8) {
            toggle();
          }
        },
      }),
    [clampPan, panOffset, toggle],
  );

  return (
    <View
      {...panResponder.panHandlers}
      style={{ width, height, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}
      accessibilityRole={zoomed ? 'imagebutton' : undefined}
      accessibilityLabel={zoomed ? '拖动查看细节，轻点缩小' : undefined}
    >
      <Pressable
        disabled={zoomed}
        onPress={toggle}
        style={{ width, height, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}
        accessibilityRole="imagebutton"
        accessibilityLabel="轻点放大"
      >
        <Animated.Image
          source={{ uri }}
          resizeMode="contain"
          style={{ width, height, transform: [{ translateX: panOffset.x }, { translateY: panOffset.y }, { scale }] }}
        />
      </Pressable>
    </View>
  );
}

function PhotoLightbox({ uris, index, onClose }: { uris: string[]; index: number | null; onClose: () => void }): JSX.Element {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [page, setPage] = useState(index ?? 0);
  const [zoomed, setZoomed] = useState(false);
  const pager = useRef<ScrollView>(null);

  useEffect(() => {
    if (index === null) return;
    setPage(index);
    setZoomed(false);
    // Open on the tapped photo (contentOffset alone is ignored on Android after layout).
    requestAnimationFrame(() => pager.current?.scrollTo({ x: index * width, animated: false }));
  }, [index, width]);

  return (
    <Modal visible={index !== null} animationType="fade" onRequestClose={onClose} statusBarTranslucent transparent>
      <View style={styles.lightbox}>
        <ScrollView
          ref={pager}
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed && uris.length > 1}
          showsHorizontalScrollIndicator={false}
          onMomentumScrollEnd={(e) => setPage(Math.round(e.nativeEvent.contentOffset.x / width))}
        >
          {uris.map((u) => (
            <ZoomablePhoto key={u} uri={u} width={width} height={height} onZoomChange={setZoomed} />
          ))}
        </ScrollView>
        <View style={[styles.lightboxTop, { paddingTop: insets.top + spacing.sm }]} pointerEvents="box-none">
          <Text style={styles.lightboxCount}>{uris.length > 1 ? `${page + 1} / ${uris.length}` : ''}</Text>
          <Pressable onPress={onClose} style={styles.lightboxClose} accessibilityRole="button" accessibilityLabel="关闭照片">
            <Ionicons name="close" size={22} color={colors.onDark} />
          </Pressable>
        </View>
        <View style={[styles.lightboxHintWrap, { bottom: insets.bottom + spacing.xl }]} pointerEvents="none">
          <Text style={styles.lightboxHint}>{zoomed ? '拖动查看 · 轻点还原' : '轻点放大'}</Text>
        </View>
      </View>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// form (create / edit)
// ---------------------------------------------------------------------------

function PinForm({
  spaceId,
  position,
  frame,
  pin,
  editStatus,
  onCancel,
  onSaved,
}: {
  spaceId: string;
  position: Vec3;
  frame: string;
  pin: MemoryPin | null;
  editStatus: MutableRefObject<PinEditStatus>;
  onCancel: () => void;
  onSaved: (m: Manifest) => void;
}): JSX.Element {
  const [title, setTitle] = useState(pin?.title ?? '');
  const [note, setNote] = useState(pin?.note ?? '');
  const [photos, setPhotos] = useState<string[]>(pin?.photos ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteRef = useRef<TextInput>(null);
  const left = MANIFEST_LIMITS.pinPhotosMax - photos.length;
  const dirty = title !== (pin?.title ?? '') || note !== (pin?.note ?? '') ||
    photos.length !== (pin?.photos.length ?? 0) || photos.some((uri, index) => pin?.photos[index] !== uri);
  useLayoutEffect(() => {
    editStatus.current = saving ? 'saving' : dirty ? 'dirty' : 'clean';
    return () => { editStatus.current = 'clean'; };
  }, [dirty, saving, editStatus]);

  const pick = async (): Promise<void> => {
    if (left <= 0) return;
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: left,
        quality: 0.85,
        exif: false,
      });
      if (res.canceled) return;
      setPhotos((prev) => [...prev, ...res.assets.map((a) => a.uri)].slice(0, MANIFEST_LIMITS.pinPhotosMax));
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法打开相册');
    }
  };

  const save = async (): Promise<void> => {
    if (editStatus.current === 'saving') return;
    if (!title.trim()) {
      setError('请填写记忆标题');
      return;
    }
    Keyboard.dismiss();
    editStatus.current = 'saving';
    setSaving(true);
    setError(null);
    try {
      const next = await savePin(spaceId, { id: pin?.id ?? null, opened:pin ?? undefined, frame, position, title, note, photos });
      onSaved(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      editStatus.current = dirty ? 'dirty' : 'clean';
      setSaving(false);
    }
  };

  return (
    <>
      <View style={styles.formHead}>
        <Text style={styles.sheetTitle}>{pin ? '编辑记忆' : '新的记忆锚点'}</Text>
      </View>
      <TextInput
        value={title}
        editable={!saving}
        onChangeText={setTitle}
        placeholder="标题，例如：窗边的那盆绿萝"
        placeholderTextColor={colors.stoneLight}
        maxLength={MANIFEST_LIMITS.pinTitleMax}
        style={styles.input}
        returnKeyType="next"
        blurOnSubmit={false}
        onSubmitEditing={() => noteRef.current?.focus()}
      />
      <TextInput
        ref={noteRef}
        value={note}
        editable={!saving}
        onChangeText={setNote}
        placeholder="写点什么：那天发生了什么、和谁在一起…"
        placeholderTextColor={colors.stoneLight}
        maxLength={MANIFEST_LIMITS.pinNoteMax}
        style={[styles.input, styles.textarea]}
        multiline
        textAlignVertical="top"
      />
      <Text style={styles.counter}>
        {note.length}/{MANIFEST_LIMITS.pinNoteMax}
      </Text>

      <View style={styles.photoHead}>
        <Text style={styles.label}>照片</Text>
        <Text style={styles.counter}>
          {photos.length}/{MANIFEST_LIMITS.pinPhotosMax}
        </Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbRow}>
        {photos.map((p, i) => {
          const uri = photoUri(spaceId, p);
          return (
            <View key={`${p}-${i}`} style={styles.thumb}>
              {uri ? <Image source={{ uri }} style={styles.thumbImg} /> : <View style={styles.thumbImg} />}
              <Pressable
                onPress={() => setPhotos((prev) => prev.filter((_, j) => j !== i))}
                disabled={saving}
                style={styles.thumbRemove}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="移除照片"
              >
                <Ionicons name="close" size={13} color={colors.white} />
              </Pressable>
            </View>
          );
        })}
        {left > 0 ? (
          <Pressable disabled={saving} onPress={() => void pick()} style={styles.addThumb} accessibilityRole="button" accessibilityLabel="添加照片">
            <Ionicons name="images-outline" size={20} color={colors.stone} />
            <Text style={styles.addThumbText}>添加</Text>
          </Pressable>
        ) : null}
      </ScrollView>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <View style={styles.formActions}>
        <Pressable onPress={onCancel} style={styles.ghostBtn} disabled={saving} accessibilityRole="button">
          <Text style={styles.ghostText}>取消</Text>
        </Pressable>
        <Pressable
          onPress={() => void save()}
          style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          disabled={saving}
          accessibilityRole="button"
        >
          {saving ? (
            <ActivityIndicator color={colors.white} />
          ) : (
            <>
              <Ionicons name="checkmark" size={18} color={colors.white} />
              <Text style={styles.primaryText}>保存记忆</Text>
            </>
          )}
        </Pressable>
      </View>
      <Text style={styles.footNote}>保存后可在手机离线查看</Text>
    </>
  );
}

// ---------------------------------------------------------------------------
// detail (view)
// ---------------------------------------------------------------------------

function PinDetail({
  spaceId,
  pin,
  unplaced,
  onReposition,
  onEdit,
  onDelete,
  onBackToList,
}: {
  spaceId: string;
  pin: MemoryPin;
  unplaced: boolean;
  onReposition: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onBackToList: () => void;
}): JSX.Element {
  const { width, height: screenH } = useWindowDimensions();
  const slideW = Math.min(width, SHEET_MAX_W) - spacing.xl * 2;
  const slideH = Math.round(Math.min(slideW * 0.62, screenH * 0.34));
  const [page, setPage] = useState(0);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const carousel = useRef<ScrollView>(null);
  const pageRef = useRef(0);
  const uris = pin.photos.map((p) => photoUri(spaceId, p)).filter((u): u is string => !!u);

  // Rotation changes the slide width: keep the same photo in view instead of a half-page offset.
  useEffect(() => {
    carousel.current?.scrollTo({ x: pageRef.current * slideW, animated: false });
  }, [slideW]);

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const next = Math.round(e.nativeEvent.contentOffset.x / slideW);
    pageRef.current = next;
    setPage(next);
  };

  return (
    <>
      {uris.length > 0 ? (
        <View>
          <ScrollView
            ref={carousel}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            onMomentumScrollEnd={onScroll}
            style={{ width: slideW, borderRadius: radius.md }}
          >
            {uris.map((u, i) => (
              <Pressable key={u} onPress={() => setLightbox(i)} accessibilityRole="imagebutton" accessibilityLabel="查看大图">
                <Image source={{ uri: u }} style={{ width: slideW, height: slideH }} resizeMode="cover" />
              </Pressable>
            ))}
          </ScrollView>
          <View style={styles.expandHint} pointerEvents="none">
            <Ionicons name="expand-outline" size={12} color={colors.onDark} />
          </View>
          {uris.length > 1 ? (
            <View style={styles.dots}>
              {uris.map((u, i) => (
                <View key={u} style={[styles.dot, i === page && styles.dotOn]} />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
      <View style={styles.detailHead}>
        <View style={styles.pinMark} />
        <Text style={styles.detailTitle} numberOfLines={3}>
          {pin.title}
        </Text>
      </View>
      <View style={styles.detailMeta}>
        <Text style={styles.metaMono}>{formatDateTime(pin.created_at)}</Text>
        <Pressable
          onPress={onReposition}
          accessibilityRole="button"
          accessibilityLabel={unplaced ? '在当前模型上定位这条记忆' : '重新定位锚点'}
          style={({ pressed }) => [styles.moveBtn, unplaced && styles.moveBtnActive, pressed && styles.pressed]}
        >
          <Ionicons name="locate-outline" size={17} color={colors.amber} />
          <Text style={styles.label}>{unplaced ? '在画面上定位' : '重新定位'}</Text>
        </Pressable>
      </View>
      {unplaced ? <Text style={styles.noteEmpty}>模型已更新，选好新位置后，记忆会重新显示在画面上。</Text> : null}
      {pin.note ? <Text style={styles.note}>{pin.note}</Text> : <Text style={styles.noteEmpty}>没有写下文字</Text>}
      <View style={styles.formActions}>
        <Pressable onPress={onBackToList} style={styles.ghostBtn} accessibilityRole="button" accessibilityLabel="全部锚点">
          <Ionicons name="list-outline" size={18} color={colors.stone} />
        </Pressable>
        <Pressable onPress={onDelete} style={styles.ghostBtn} accessibilityRole="button">
          <Ionicons name="trash-outline" size={17} color={colors.error} />
          <Text style={[styles.ghostText, { color: colors.error }]}>删除</Text>
        </Pressable>
        <Pressable
          onPress={onEdit}
          style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          accessibilityRole="button"
        >
          <Ionicons name="create-outline" size={18} color={colors.white} />
          <Text style={styles.primaryText}>编辑</Text>
        </Pressable>
      </View>
      <PhotoLightbox uris={uris} index={lightbox} onClose={() => setLightbox(null)} />
    </>
  );
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

function PinList({ manifest, onSelect, onPersisted }: { manifest: Manifest; onSelect: (id: string) => void;
  onPersisted:PinBottomSheetProps['onPersisted'] }): JSX.Element {
  const pins = useMemo(
    () => [...manifest.pins].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [manifest.pins],
  );
  return (
    <>
      <View style={styles.formHead}>
        <Text style={styles.sheetTitle}>记忆锚点</Text>
        <Text style={styles.metaMono}>
          {pins.length}/{MANIFEST_LIMITS.pinsMax}
        </Text>
      </View>
      {manifest.pending_pins?.length ? <View>
        <Text style={styles.sheetTitle}>待处理草稿 · {manifest.pending_pins.length}</Text>
        <Text style={styles.listEmptyHint}>草稿保存在手机上。腾出位置后，可将它移入空间并同步。</Text>
        {manifest.pending_pins.map(p => <View key={p.id}>
          <Text style={styles.listTitle}>{p.title} · {p.photos.length} 张照片</Text>
          <Text style={styles.noteEmpty}>{p.note}</Text>
          <View style={styles.listRow}>
            <Pressable accessibilityRole="button" onPress={() => void promoteDraft(manifest.id,p.id)
              .then(m=>onPersisted(m,'saved')).catch(e=>Alert.alert('暂时无法移入',String(e)))}>
              <Text style={styles.listTitle}>移入锚点</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={()=>Alert.alert('放弃此草稿？','这份尚未同步的内容将被移除。',[
              {text:'取消',style:'cancel'},{text:'放弃草稿',style:'destructive',onPress:()=>void deletePin(manifest.id,p.id)
                .then(m=>onPersisted(m,'deleted')).catch(e=>Alert.alert('删除失败',String(e)))},
            ])}><Text style={styles.noteEmpty}>放弃草稿</Text></Pressable>
          </View>
        </View>)}
        <View style={styles.sep}/>
      </View> : null}
      {pins.length === 0 ? (
        <View style={styles.listEmpty}>
          <Ionicons name="location-outline" size={26} color={colors.stoneLight} />
          <Text style={styles.noteEmpty}>还没有记忆锚点</Text>
          <Text style={styles.listEmptyHint}>切换到「钉记忆」，点击物体表面即可放置</Text>
        </View>
      ) : (
        <View>
          {pins.map((item, i) => (
            <View key={item.id}>
              {i > 0 ? <View style={styles.sep} /> : null}
              <Pressable
                onPress={() => onSelect(item.id)}
                style={({ pressed }) => [styles.listRow, pressed && { backgroundColor: colors.inkSoft }]}
                accessibilityRole="button"
              >
                <View style={styles.pinMark} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.listTitle} numberOfLines={1}>
                    {manifest.unplaced_pins?.[item.id] ? '待定位 · ' : item.id.startsWith('conflict_') ? '冲突副本 · ' : ''}{item.title}
                  </Text>
                  <Text style={styles.metaMono}>{formatDateTime(item.created_at)}</Text>
                </View>
                {item.photos.length > 0 ? (
                  <View style={styles.listPhotos}>
                    <Ionicons name="image-outline" size={12} color={colors.stone} />
                    <Text style={styles.metaMono}>{item.photos.length}</Text>
                  </View>
                ) : null}
                <Ionicons name="chevron-forward" size={16} color={colors.stoneLight} />
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// sheet shell
// ---------------------------------------------------------------------------

export function PinBottomSheet({
  spaceId,
  manifest,
  state,
  bottomInset,
  onClose,
  onChange,
  onReposition,
  editStatus,
  onPersisted,
}: PinBottomSheetProps): JSX.Element | null {
  const { height: screenH } = useWindowDimensions();
  const [keyboardH, setKeyboardH] = useState(0);
  const lifted = keyboardH > 0;
  // On Android (`adjustResize`), `useWindowDimensions().height` is already shrunk above the
  // keyboard, so subtracting `keyboardH` again would crush the sheet to ~90–144 dp.
  const availH = Platform.OS === 'ios' ? screenH - keyboardH : screenH;
  const minH = Math.round(screenH * MIN_FRAC);
  const maxH = Math.round(screenH * MAX_FRAC);
  /** Fixed sheet height; capped while the keyboard takes part of the screen. */
  const sheetH = lifted ? Math.max(Math.round(minH * 0.6), Math.min(maxH, availH - KEYBOARD_TOP_GAP)) : maxH;
  const maxY = 0;
  const minY = Math.max(0, sheetH - minH);
  const closedY = sheetH + CLOSED_EXTRA;

  const ty = useRef(new Animated.Value(closedY)).current;
  const tyNow = useRef(closedY);
  const dragStart = useRef(0);
  const releaseVelocity = useRef(0);
  const [rendered, setRendered] = useState<PinSheetState | null>(state);
  const [atMin, setAtMin] = useState(false);
  const open = state !== null;
  const openRef = useRef(open);
  openRef.current = open;
  // Latest onClose without rebuilding the PanResponder mid-gesture on every parent render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onPersistedRef = useRef(onPersisted);
  onPersistedRef.current = onPersisted;
  const safePersisted = useCallback((m: Manifest, action: 'saved' | 'deleted') => {
    if (!openRef.current) return;
    onPersistedRef.current(m, action);
  }, []);

  // Track the keyboard to cap the sheet height (both platforms) and lift it (iOS only: Android's
  // adjustResize already moves the window bottom above the keyboard).
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => setKeyboardH(e.endCoordinates.height));
    const hide = Keyboard.addListener(hideEvt, () => setKeyboardH(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  useEffect(() => {
    const id = ty.addListener(({ value }) => {
      tyNow.current = value;
    });
    return () => ty.removeListener(id);
  }, [ty]);

  const animateTo = useCallback(
    (to: number, velocity = 0, done?: () => void) => {
      setAtMin(to > 0 && to < closedY - 1);
      Animated.spring(ty, {
        toValue: to,
        velocity,
        useNativeDriver: true,
        overshootClamping: to >= closedY,
        ...SPRING,
      }).start(({ finished }) => {
        if (finished && done) done();
      });
    },
    [closedY, ty],
  );

  useEffect(() => {
    if (state) {
      setRendered(state);
      const form = state.kind === 'create' || state.kind === 'edit';
      const isOpen = tyNow.current < sheetH;
      animateTo(form ? maxY : isOpen ? Math.min(tyNow.current, minY) : minY);
    } else if (rendered) {
      const v = releaseVelocity.current;
      releaseVelocity.current = 0;
      animateTo(closedY, v, () => setRendered(null));
    } else {
      // Orientation change while closed: keep the offscreen offset synced with the new height.
      tyNow.current = closedY;
      ty.setValue(closedY);
    }
    // `rendered` is intentionally not a dependency: it only gates the close animation.
  }, [state, sheetH, minY, closedY, animateTo, ty]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
        onPanResponderGrant: () => {
          ty.stopAnimation();
          dragStart.current = tyNow.current;
        },
        onPanResponderMove: (_, g) => {
          ty.setValue(Math.max(maxY, Math.min(sheetH, dragStart.current + g.dy)));
        },
        onPanResponderRelease: (_, g) => {
          const y = Math.max(maxY, dragStart.current + g.dy);
          const visible = sheetH - y;
          if (visible < minH - 60 || g.vy > 1.4) {
            if (editStatus.current === 'clean') releaseVelocity.current = g.vy;
            else animateTo(maxY); // Dismissal can be declined or blocked while saving.
            onCloseRef.current();
            return;
          }
          const mid = (minY + maxY) / 2;
          const toMax = g.vy < -0.6 || (y < mid && g.vy <= 0.6);
          animateTo(toMax ? maxY : minY, g.vy);
        },
        onPanResponderTerminate: () => animateTo(tyNow.current < minY / 2 ? maxY : minY),
      }),
    [animateTo, editStatus, minH, minY, sheetH, ty],
  );

  if (!rendered) return null;
  const view = rendered;
  const pinById = (id: string): MemoryPin | null => manifest.pins.find((p) => p.id === id) ?? null;

  let body: JSX.Element;
  if (view.kind === 'create') {
    body = (
      <PinForm
        key={`create-${view.position.join(',')}`}
        spaceId={spaceId}
        frame={view.frame}
        position={view.position}
        pin={null}
        editStatus={editStatus}
        onCancel={onClose}
        onSaved={(m) => safePersisted(m, 'saved')}
      />
    );
  } else if (view.kind === 'edit') {
    const pin = view.opened;
    body = (
      <PinForm
        key={`edit-${pin.id}`}
        spaceId={spaceId}
        frame={view.frame}
        position={pin.position}
        pin={pin}
        editStatus={editStatus}
        onCancel={() => onChange({ kind: 'view', pinId: pin.id })}
        onSaved={(m) => safePersisted(m, 'saved')}
      />
    );
  } else if (view.kind === 'view') {
    const pin = pinById(view.pinId);
    body = pin ? (
      <PinDetail
        key={pin.id}
        spaceId={spaceId}
        pin={pin}
        unplaced={!!manifest.unplaced_pins?.[pin.id]}
        onReposition={() => onReposition(pin)}
        onEdit={() => onChange({ kind: 'edit', pinId: pin.id, opened:pin,
          frame:manifest.unplaced_pins?.[pin.id] ?? manifest.coordinate_frame_id ?? 'legacy' })}
        onBackToList={() => onChange({ kind: 'list' })}
        onDelete={() =>
          Alert.alert('删除这条记忆？', '锚点、文字和照片将从这个空间移除。', [
            { text: '保留', style: 'cancel' },
            {
              text: '删除',
              style: 'destructive',
              onPress: () => {
                deletePin(spaceId, pin.id)
                  .then((m) => safePersisted(m, 'deleted'))
                  .catch((e: unknown) => Alert.alert('删除失败', e instanceof Error ? e.message : String(e)));
              },
            },
          ])
        }
      />
    ) : (
      <Text style={styles.noteEmpty}>该记忆已被删除</Text>
    );
  } else {
    body = <PinList manifest={manifest} onPersisted={safePersisted} onSelect={(id) => onChange({ kind: 'view', pinId: id })} />;
  }

  // At the 40% snap the lower part of the fixed-height sheet is off screen: pad the scroll
  // content by that amount so its last rows can still be scrolled into view.
  const offscreen = atMin ? minY : 0;
  return (
    <View pointerEvents="box-none" style={[styles.sheetWrap, { bottom: Platform.OS === 'ios' ? keyboardH : 0 }]}>
      <Animated.View
        style={[styles.sheet, { height: sheetH, transform: [{ translateY: ty }] }]}
        pointerEvents={open ? 'auto' : 'none'}
      >
        <View {...pan.panHandlers} style={styles.handleArea}>
          <View style={styles.grabber} />
        </View>
        {/* Sibling of the pan area (not a child), so the PanResponder can never swallow its tap. */}
        <Pressable onPress={onClose} style={styles.close} accessibilityRole="button" accessibilityLabel="关闭">
          <Ionicons name="close" size={18} color={colors.stone} />
        </Pressable>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            { paddingBottom: (lifted ? spacing.md : bottomInset) + spacing.xl + offscreen },
          ]}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheetWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
  },
  sheet: {
    width: '100%',
    maxWidth: SHEET_MAX_W,
    alignSelf: 'center',
    backgroundColor: colors.paper,
    borderTopLeftRadius: radius.lg + 4,
    borderTopRightRadius: radius.lg + 4,
    overflow: 'hidden',
    elevation: 24,
    shadowColor: colors.ink,
    shadowOpacity: 0.25,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: -6 },
  },
  handleArea: { height: TOUCH_MIN, alignItems: 'center', justifyContent: 'center' },
  grabber: { width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border },
  close: {
    position: 'absolute',
    right: spacing.sm,
    top: 0,
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  content: { paddingHorizontal: spacing.xl, gap: spacing.md },
  formHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  sheetTitle: { ...type.title },
  input: {
    minHeight: 46,
    borderRadius: radius.md,
    backgroundColor: colors.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    fontSize: 15,
    color: colors.ink,
  },
  textarea: { minHeight: 110 },
  counter: { ...mono, fontSize: 11, color: colors.stoneLight, alignSelf: 'flex-end', marginTop: -spacing.sm },
  photoHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  label: { ...type.label },
  thumbRow: { gap: spacing.sm },
  thumb: { width: 76, height: 76, borderRadius: radius.sm, overflow: 'hidden', backgroundColor: colors.placeholder },
  thumbImg: { width: '100%', height: '100%', backgroundColor: colors.placeholder },
  // 24 dp visual + 10 dp hitSlop on every side = 44 dp touch target.
  thumbRemove: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassDark,
  },
  addThumb: {
    width: 76,
    height: 76,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.stoneLight,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  addThumbText: { fontSize: 11, color: colors.stone },
  error: { color: colors.error, fontSize: 13 },
  formActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  ghostBtn: {
    height: 48,
    minWidth: 48,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: 4,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.card,
  },
  ghostText: { fontSize: 15, fontWeight: '600', color: colors.stone },
  primaryBtn: {
    flex: 1,
    height: 48,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  pressed: { opacity: 0.9, transform: [{ scale: 0.98 }] },
  primaryText: { fontSize: 15, fontWeight: '700', color: colors.white },
  footNote: { ...type.caption, textAlign: 'center' },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 5, marginTop: spacing.sm },
  dot: { width: 5, height: 5, borderRadius: 3, backgroundColor: colors.border },
  dotOn: { backgroundColor: colors.amber, width: 14 },
  expandHint: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassDark,
  },
  detailHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  pinMark: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.amber,
    borderWidth: 2,
    borderColor: colors.amberSoft,
  },
  detailTitle: { ...type.title, fontSize: 20, lineHeight: 27, flex: 1 },
  detailMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.sm },
  moveBtn: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.md, minHeight: 44, borderRadius: radius.pill },
  moveBtnActive: { backgroundColor: colors.amberSoft },
  metaMono: { ...mono, fontSize: 12, color: colors.stone },
  note: { ...type.body, lineHeight: 23 },
  noteEmpty: { ...type.caption, fontSize: 13 },
  listEmpty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  listEmptyHint: { ...type.caption, textAlign: 'center' },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md, borderRadius: radius.sm },
  listTitle: { fontSize: 15, fontWeight: '600', color: colors.ink },
  listPhotos: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  lightbox: { flex: 1, backgroundColor: colors.viewport },
  lightboxTop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
  },
  lightboxCount: { ...mono, fontSize: 13, color: colors.onDarkMuted },
  lightboxClose: {
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    borderRadius: TOUCH_MIN / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassDark,
  },
  lightboxHintWrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  lightboxHint: { fontSize: 12, color: colors.onDarkMuted },
});
