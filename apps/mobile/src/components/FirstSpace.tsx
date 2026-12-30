import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { canGenerateHere } from '../services/deviceReconstruction';
import { openExample, studyCover } from '../services/exampleSpace';
import { colors, radius, spacing, type } from '../theme/tokens';
import { showToast } from './Toast';

interface Props {
  onOpenSpace: (id: string) => void;
  onCapture: () => void;
  onImport: () => void;
  importing: boolean;
}

/** First run should work with the radios off, including the sample viewer. */
export function FirstSpace({ onOpenSpace, onCapture, onImport, importing }: Props): JSX.Element {
  const { height, width } = useWindowDimensions();
  const [opening, setOpening] = useState(false);
  const lock = useRef(false);
  const landscape = width > 670 && width > height;
  const open = async () => {
    if (lock.current) return;
    lock.current = true;
    setOpening(true);
    try {
      onOpenSpace(await openExample());
    } catch (e) {
      showToast('示例暂时打不开', { tone: 'warn', detail: e instanceof Error ? e.message : '请稍后再试' });
    } finally { lock.current = false; setOpening(false); }
  };
  const disabled = opening || importing;
  return (
    <View style={[styles.start, landscape && styles.wide]}>
      <Pressable onPress={() => void open()} disabled={disabled} accessibilityRole="button"
        accessibilityLabel="打开示例空间，体验离线 3D 漫游"
        style={({ pressed }) => [styles.example, { height: Math.min(414, Math.max(185, height * (landscape ? 0.56 : 0.36))) },
          landscape && { width: '50%' }, pressed && styles.dim]}>
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <Image source={studyCover} resizeMode="cover" style={styles.cover} />
        </View>
        <LinearGradient colors={[colors.scrimClear, colors.scrim]} locations={[0.45, 1]} style={StyleSheet.absoluteFill} />
        <View style={styles.tag}>
          <Ionicons name="cube-outline" color={colors.white} size={14} />
          <Text style={styles.tagText}>示例空间</Text>
        </View>
        <View style={styles.caption}>
          <View style={styles.grow}>
            <Text style={styles.sampleName}>走进书房</Text>
            <Text style={styles.sampleHint}>转动视角，轻触光点看一段记忆</Text>
          </View>
          <View style={styles.arrow}>{opening ? <ActivityIndicator color={colors.white} /> :
            <Ionicons name="arrow-forward" size={20} color={colors.white} />}</View>
        </View>
      </Pressable>
      <View style={[styles.actions, landscape && styles.grow]}>
        <Text style={styles.headline}>留住眼前的空间</Text>
        <Text style={styles.intro}>对准书桌、沙发或房间一角，沿弧线慢走一段。{canGenerateHere ?
          '原片留在手机，本机就能生成 3D 空间。' : '拍完先在手机回看，连接计算设备后可生成 3D 空间。'}</Text>
        <View style={styles.row}>
          <Pressable style={({pressed}) => [styles.primary, pressed && styles.dim]} disabled={disabled}
            accessibilityRole="button" onPress={onCapture}>
            <Ionicons name="videocam" size={18} color={colors.white} />
            <Text style={styles.primaryText}>开始拍摄</Text>
          </Pressable>
          <Pressable style={({pressed}) => [styles.secondary, pressed && styles.dim]} disabled={disabled}
            accessibilityRole="button" onPress={onImport}>
            {importing ? <ActivityIndicator color={colors.ink} /> : <Ionicons name="images-outline" size={18} color={colors.ink} />}
            <Text style={styles.secondaryText}>{importing ? '正在导入' : '导入视频'}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  start: { width: '100%', alignSelf: 'center', gap: spacing.xl, maxWidth: 620, paddingTop: spacing.sm, paddingBottom: spacing.xl },
  wide: { maxWidth: 1090, alignItems: 'center', flexDirection: 'row' },
  grow: { flex: 1, minWidth: 0 },
  example: { borderRadius: 24, overflow: 'hidden', padding: 18, backgroundColor: colors.placeholderDeep, justifyContent: 'space-between' },
  cover: { width: '100%', height: '100%' },
  tag: { flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', backgroundColor: colors.glassDark,
    borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 6 },
  tagText: { ...type.caption, color: colors.white, fontWeight: '600' },
  caption: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  sampleName: { ...type.title, fontSize: 21, lineHeight: 28, color: colors.white, fontWeight: '700' },
  sampleHint: { ...type.caption, color: colors.onDark, marginTop: 4 },
  arrow: { borderRadius: 22, width: 42, height: 42, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.glassDark, borderWidth: 1, borderColor: colors.hairlineDark },
  actions: { gap: 10, paddingHorizontal: 4 },
  headline: { ...type.display, fontSize: 23, lineHeight: 30 },
  intro: { ...type.body, fontSize: 14, lineHeight: 23, color: colors.stone },
  row: { marginTop: 8, flexDirection: 'row', gap: spacing.md, flexWrap: 'wrap' },
  primary: { flex: 1, minWidth: 118, backgroundColor: colors.ink, minHeight: 50, borderRadius: radius.md, justifyContent: 'center',
    alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  secondary: { flex: 1, minWidth: 118, minHeight: 50, borderRadius: radius.md, justifyContent: 'center',
    alignItems: 'center', flexDirection: 'row', gap: spacing.sm, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border },
  primaryText: { ...type.body, color: colors.white, fontWeight: '600' },
  secondaryText: { ...type.body, fontWeight: '600' },
  dim: { opacity: 0.77 },
});
