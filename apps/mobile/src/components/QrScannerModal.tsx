/**
 * Pairing QR scanner (CameraView barcode scanning, `qr` only).
 * Accepts the Worker's `qr_payload` JSON or `keepspace://pair?url=...&token=...`.
 */
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Modal, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, radius, spacing } from '../theme/tokens';
import { parsePairingCode, type ParsedPairing } from '../utils/pairing';

export interface QrScannerModalProps {
  visible: boolean;
  onClose: () => void;
  onResult: (pairing: ParsedPairing) => void;
}

/** Viewfinder edge: 240 dp on portrait phones, shrinks in short landscape windows so the caption fits. */
const FRAME_MAX = 240;

export function QrScannerModal({ visible, onClose, onResult }: QrScannerModalProps): JSX.Element {
  const insets = useSafeAreaInsets();
  const { width: winW, height: winH } = useWindowDimensions();
  const frame = Math.round(Math.min(FRAME_MAX, Math.min(winW, winH) * 0.55));
  const [perm, requestPerm, getPerm] = useCameraPermissions();
  const [hint, setHint] = useState<string | null>(null);
  const handled = useRef(false);
  const lastBad = useRef<string>('');
  const asked = useRef(false);

  useEffect(() => {
    if (!visible) return;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void getPerm();
    });
    return () => sub.remove();
  }, [visible, getPerm]);

  useEffect(() => {
    if (!visible) {
      asked.current = false;
      return;
    }
    handled.current = false;
    lastBad.current = '';
    setHint(null);
    // Ask once per open; a denial must not re-trigger the system dialog in a loop.
    if (perm && !perm.granted && perm.canAskAgain && !asked.current) {
      asked.current = true;
      void requestPerm();
    }
  }, [visible, perm, requestPerm]);

  const onScanned = (r: BarcodeScanningResult): void => {
    if (handled.current) return;
    const parsed = parsePairingCode(r.data);
    if (!parsed) {
      if (lastBad.current !== r.data) {
        lastBad.current = r.data;
        setHint('这不是 KeepSpace 配对码，请扫描节点终端或桌面控制台上的二维码');
      }
      return;
    }
    handled.current = true;
    onResult(parsed);
  };

  const granted = perm?.granted ?? false;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.root}>
        {visible && granted ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={onScanned}
          />
        ) : null}

        <View style={[styles.top, { paddingTop: insets.top + spacing.sm }]}>
          <Pressable onPress={onClose} style={styles.roundBtn} hitSlop={8} accessibilityLabel="关闭扫码">
            <Ionicons name="close" size={22} color={colors.onDark} />
          </Pressable>
          <Text style={styles.title}>扫码配对节点</Text>
          <View style={{ width: 42 }} />
        </View>

        {granted ? (
          <View pointerEvents="none" style={styles.center}>
            <View style={{ width: frame, height: frame }}>
              <View style={[styles.corner, styles.tl]} />
              <View style={[styles.corner, styles.tr]} />
              <View style={[styles.corner, styles.bl]} />
              <View style={[styles.corner, styles.br]} />
            </View>
            <Text style={styles.caption}>对准电脑终端或桌面控制台显示的配对二维码</Text>
            {hint ? <Text style={styles.hint}>{hint}</Text> : null}
          </View>
        ) : (
          <View style={styles.center}>
            <Ionicons name="qr-code-outline" size={40} color={colors.onDarkMuted} />
            <Text style={styles.caption}>扫码需要相机权限</Text>
            <Pressable
              style={styles.permBtn}
              onPress={() => (perm && !perm.canAskAgain ? void Linking.openSettings() : void requestPerm())}
              accessibilityRole="button"
            >
              <Text style={styles.permText}>{perm && !perm.canAskAgain ? '前往系统设置' : '授予相机权限'}</Text>
            </Pressable>
          </View>
        )}
      </View>
    </Modal>
  );
}

const C = 26;
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.viewport },
  top: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
  },
  roundBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.glassDark,
  },
  title: { color: colors.onDark, fontSize: 16, fontWeight: '700' },
  center: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.xxl, gap: spacing.lg },
  corner: { position: 'absolute', width: C, height: C, borderColor: colors.amber },
  tl: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: radius.md },
  tr: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: radius.md },
  bl: { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: radius.md },
  br: { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: radius.md },
  caption: { color: colors.onDark, fontSize: 14, textAlign: 'center' },
  hint: {
    color: colors.onDark,
    fontSize: 12,
    textAlign: 'center',
    backgroundColor: colors.glassDark,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  permBtn: {
    height: 46,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.pill,
    backgroundColor: colors.amber,
    justifyContent: 'center',
  },
  permText: { color: colors.white, fontSize: 15, fontWeight: '700' },
});
