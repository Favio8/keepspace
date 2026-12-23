/**
 * Warm Minimalist Gallery design tokens (docs/CONTRACTS.md §4, docs/PRD.md §4).
 * Every color used in apps/mobile must come from here.
 */
import { Platform, type TextStyle } from 'react-native';

export const colors = {
  paper: '#FAF9F6',
  card: '#FFFFFF',
  dark: '#121212',
  viewport: '#0B0B0C',
  border: '#E7E5E4',
  ink: '#1C1917',
  stone: '#78716C',
  stoneLight: '#A8A29E',
  amber: '#D97706',
  amberSoft: 'rgba(217, 119, 6, 0.12)',
  online: '#10B981',
  warn: '#F59E0B',
  error: '#EF4444',
  glassLight: 'rgba(255, 255, 255, 0.72)',
  glassDark: 'rgba(28, 25, 23, 0.55)',
  hairlineDark: 'rgba(255, 255, 255, 0.14)',
  onDark: '#FAF9F6',
  onDarkMuted: 'rgba(250, 249, 246, 0.64)',
  // --- derived UI tints (same hues as above, alpha variants) ---
  white: '#FFFFFF',
  scrim: 'rgba(12, 10, 9, 0.78)',
  scrimClear: 'rgba(12, 10, 9, 0)',
  placeholder: '#F1EDE7',
  placeholderDeep: '#E4DDD3',
  onlineSoft: 'rgba(16, 185, 129, 0.12)',
  onlineBand: 'rgba(16, 185, 129, 0.55)',
  warnSoft: 'rgba(245, 158, 11, 0.14)',
  warnGlow: 'rgba(245, 158, 11, 0.55)',
  warnClear: 'rgba(245, 158, 11, 0)',
  errorSoft: 'rgba(239, 68, 68, 0.10)',
  amberMuted: 'rgba(217, 119, 6, 0.45)',
  amberGlass: 'rgba(217, 119, 6, 0.30)',
  glassTab: 'rgba(255, 255, 255, 0.86)',
  glassDarkStrong: 'rgba(18, 18, 18, 0.72)',
  inkSoft: 'rgba(28, 25, 23, 0.06)',
  // --- brand mark (3-plane spatial K, assets/brand-k.svg) ---
  brandPillar: '#141416',
  brandWing: '#57534E',
  brandFloor: '#E07A12',
  splashGlow: '#F3E7D6',
} as const;

export const radius = {
  sm: 8,
  md: 14,
  lg: 20,
  pill: 999,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

const monoFamily = Platform.select({ android: 'monospace', ios: 'Menlo', default: 'monospace' });

/** Monospace + tabular-nums for timestamps, coordinates, progress %, cache sizes. */
export const mono: TextStyle = {
  fontFamily: monoFamily,
  fontVariant: ['tabular-nums'],
};

/** Android pads text boxes for ascenders/descenders by default; drop it so CJK text centers in pills. */
const tight: TextStyle = Platform.OS === 'android' ? { includeFontPadding: false } : {};

/** Explicit line heights keep mixed CJK / Latin rows the same height on every device font. */
export const type = {
  display: { fontSize: 28, lineHeight: 34, fontWeight: '700', letterSpacing: -0.5, color: colors.ink, ...tight } as TextStyle,
  title: { fontSize: 18, lineHeight: 24, fontWeight: '600', color: colors.ink, ...tight } as TextStyle,
  body: { fontSize: 15, lineHeight: 22, color: colors.ink, ...tight } as TextStyle,
  caption: { fontSize: 12, lineHeight: 17, color: colors.stone, ...tight } as TextStyle,
  label: { fontSize: 13, lineHeight: 18, fontWeight: '600', color: colors.ink, ...tight } as TextStyle,
} as const;

/** Minimum touch target (Material / HIG): 44 dp. */
export const TOUCH_MIN = 44;

export const shadow = {
  card: {
    shadowColor: '#1C1917',
    shadowOpacity: 0.06,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  floating: {
    shadowColor: '#1C1917',
    shadowOpacity: 0.16,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 8 },
    elevation: 10,
  },
  /** Softer, wider lift for the floating tab capsule (less muddy than `floating` on Android). */
  tabBar: {
    shadowColor: '#1C1917',
    shadowOpacity: 0.12,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 8,
  },
} as const;
