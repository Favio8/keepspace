import { Ionicons } from '@expo/vector-icons';
import { shareAsync } from 'expo-sharing';
import { Alert, FlatList, Image, Modal, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fileExists, isSafeRelativePath, spaceFileUri } from '../storage/localVault';
import { colors, radius, spacing, type } from '../theme/tokens';
import type { Manifest } from '../types/contracts';
import { formatDateTime } from '../utils/format';

interface Props {
  manifest: Manifest;
  onClose: () => void;
  onOriginal?: () => void;
}

/** Photos and unsent drafts remain accessible even without geometry or a paired node. */
export function OfflineNotes({ manifest: m, onClose, onOriginal }: Props): JSX.Element {
  const safe = useSafeAreaInsets();
  const pins = [...m.pins, ...(m.pending_pins ?? [])];
  const exportNotes = () => Share.share({
    message: [m.title, formatDateTime(m.captured_at), ...pins.map((p, i) =>
      [(i >= m.pins.length ? '草稿 · ' : '') + p.title, p.note].filter(Boolean).join('\n'))].join('\n\n'),
  }).catch(() => Alert.alert('无法导出笔记', '请稍后再试'));
  const sharePhoto = async (uri: string) => {
    if (!(await fileExists(uri))) throw new Error('照片未保存在这台设备上');
    await shareAsync(uri, { dialogTitle: '导出照片' });
  };
  return (
    <Modal visible onRequestClose={onClose} animationType="slide">
      <View style={[s.root, { paddingTop: safe.top, paddingBottom: Math.max(safe.bottom, 16) }]}>
        <View style={s.bar}>
          <Pressable accessibilityLabel="返回相册" accessibilityRole="button" style={s.control} onPress={onClose}>
            <Ionicons name="chevron-back" size={23} color={colors.ink} />
          </Pressable>
          <Text style={s.heading} numberOfLines={1}>{m.title}</Text>
          <Pressable accessibilityRole="button" style={s.control} onPress={exportNotes}>
            <Text style={type.label}>导出文字</Text>
          </Pressable>
        </View>
        <FlatList data={pins} keyExtractor={p => p.id} contentContainerStyle={s.list}
          ListHeaderComponent={<View style={s.info}>
            <Text style={type.body}>这台设备暂时没有可用的 3D 模型。已保存的记忆和草稿仍可查看。</Text>
            {onOriginal && <Pressable style={s.control} accessibilityRole="button" onPress={onOriginal}>
              <Text style={type.label}>打开本机原片</Text>
            </Pressable>}
          </View>}
          renderItem={({ item, index }) => <View style={s.pin}>
            <Text style={type.caption}>{index >= m.pins.length ? '待处理草稿 · ' : ''}{formatDateTime(item.created_at)}</Text>
            <Text selectable style={type.title}>{item.title}</Text>
            {!!item.note && <Text selectable style={type.body}>{item.note}</Text>}
            <View style={s.row}>{item.photos.filter(isSafeRelativePath).map((path, i) => {
              const uri = spaceFileUri(m.id, path);
              return <Pressable key={path + i} accessibilityRole="button" accessibilityLabel={'导出照片 ' + (i+1)}
                onPress={() => void sharePhoto(uri).catch(e => Alert.alert('未能导出', String(e)))}>
                <View style={s.thumb}><Ionicons name="image-outline" size={20} color={colors.stoneLight} />
                  <Image source={{ uri }} style={StyleSheet.absoluteFill} /></View>
              </Pressable>;
            })}</View>
          </View>} />
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.paper },
  heading: { ...type.title, flex: 1 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: spacing.md },
  control: { minHeight: 48, minWidth: 48, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center' },
  list: { gap: spacing.md, padding: spacing.lg },
  info: { gap: 8, padding: spacing.lg, backgroundColor: colors.amberSoft, borderRadius: radius.md },
  pin: { backgroundColor: colors.card, padding: spacing.lg, gap: 8, borderRadius: radius.md },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  thumb: { backgroundColor: colors.inkSoft, height: 98, width: 98, borderRadius: radius.sm, overflow: 'hidden',
    alignItems: 'center', justifyContent: 'center' },
});
