// Proportional type-ramp steps paired with their monospace (-1px) pixel sizes
// and proportional line heights. Every monospace step sits 1px under the
// proportional step at the same position while retaining that step's leading
// so monospace cells align with ordinary text in the same row.
export const MONO_TYPE_STEPS = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000] as const;
export type MonoTypeStep = (typeof MONO_TYPE_STEPS)[number];

export interface MonoRampEntry {
  readonly baseFontSizeToken: string;
  readonly baseLineHeightToken: string;
  readonly fontSizePx: number;
  readonly lineHeightPx: number;
}

export const MONO_RAMP: Record<MonoTypeStep, MonoRampEntry> = {
  100: { baseFontSizeToken: '--fontSizeBase100', baseLineHeightToken: '--lineHeightBase100', fontSizePx: 9, lineHeightPx: 14 },
  200: { baseFontSizeToken: '--fontSizeBase200', baseLineHeightToken: '--lineHeightBase200', fontSizePx: 11, lineHeightPx: 16 },
  300: { baseFontSizeToken: '--fontSizeBase300', baseLineHeightToken: '--lineHeightBase300', fontSizePx: 13, lineHeightPx: 20 },
  400: { baseFontSizeToken: '--fontSizeBase400', baseLineHeightToken: '--lineHeightBase400', fontSizePx: 15, lineHeightPx: 22 },
  500: { baseFontSizeToken: '--fontSizeBase500', baseLineHeightToken: '--lineHeightBase500', fontSizePx: 19, lineHeightPx: 28 },
  600: { baseFontSizeToken: '--fontSizeBase600', baseLineHeightToken: '--lineHeightBase600', fontSizePx: 21, lineHeightPx: 32 },
  700: { baseFontSizeToken: '--fontSizeHero700', baseLineHeightToken: '--lineHeightHero700', fontSizePx: 27, lineHeightPx: 36 },
  800: { baseFontSizeToken: '--fontSizeHero800', baseLineHeightToken: '--lineHeightHero800', fontSizePx: 31, lineHeightPx: 40 },
  900: { baseFontSizeToken: '--fontSizeHero900', baseLineHeightToken: '--lineHeightHero900', fontSizePx: 39, lineHeightPx: 52 },
  1000: { baseFontSizeToken: '--fontSizeHero1000', baseLineHeightToken: '--lineHeightHero1000', fontSizePx: 67, lineHeightPx: 92 },
};

// 1px under WinUI BodyLarge (18px / 24px), used for standalone device codes.
export const MONO_DISPLAY_METRICS = {
  fontSizePx: 17,
  lineHeightPx: 24,
} as const;

export const monoFontSizeVar = (step: MonoTypeStep): `--floway-font-size-mono-${MonoTypeStep}` =>
  `--floway-font-size-mono-${step}`;

export const monoLineHeightVar = (step: MonoTypeStep): `--floway-line-height-mono-${MonoTypeStep}` =>
  `--floway-line-height-mono-${step}`;

/**
 * CSS declaration block for `.css.ts` stylesheets that style monospace text
 * directly. Pairs `--fontFamilyMonospace` with the `-1px` size and proportional
 * leading of `step` so a rule cannot declare the face without stepping down.
 */
export const monoCss = (step: MonoTypeStep = 300): string =>
  `font-family: var(--fontFamilyMonospace);\n  font-size: var(${monoFontSizeVar(step)});\n  line-height: var(${monoLineHeightVar(step)});`;
