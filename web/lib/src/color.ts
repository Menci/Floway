export interface Rgba {
  r: number;
  g: number;
  b: number;
  alpha: number;
}

const HEX_RE = /^#(?:([\da-f])([\da-f])([\da-f])([\da-f])?|([\da-f]{2})([\da-f]{2})([\da-f]{2})([\da-f]{2})?)$/iu;

export const parseHexColor = (hex: string): Rgba => {
  const match = HEX_RE.exec(hex);
  if (!match) throw new TypeError(`Not a hex colour: ${hex}`);
  if (match[1] !== undefined) {
    return {
      r: Number.parseInt(match[1] + match[1], 16) / 255,
      g: Number.parseInt(match[2]! + match[2]!, 16) / 255,
      b: Number.parseInt(match[3]! + match[3]!, 16) / 255,
      alpha: match[4] !== undefined ? Number.parseInt(match[4] + match[4], 16) / 255 : 1,
    };
  }
  return {
    r: Number.parseInt(match[5]!, 16) / 255,
    g: Number.parseInt(match[6]!, 16) / 255,
    b: Number.parseInt(match[7]!, 16) / 255,
    alpha: match[8] !== undefined ? Number.parseInt(match[8], 16) / 255 : 1,
  };
};

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v);

const toHexByte = (v: number): string => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');

export const formatHexRgb = (r: number, g: number, b: number): string =>
  `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;

// IEC 61966-2-1 sRGB transfer function (threshold 0.04045 matches WCAG 2.2 / CSS Color 4).
// https://www.w3.org/TR/css-color-4/#rgb-to-xyz
export const srgbToLinear = (c: number): number => {
  const abs = Math.abs(c);
  if (abs <= 0.04045) return c / 12.92;
  return Math.sign(c) * (((abs + 0.055) / 1.055) ** 2.4);
};

export const linearToSrgb = (c: number): number => {
  const abs = Math.abs(c);
  if (abs <= 0.0031308) return 12.92 * c;
  return Math.sign(c) * (1.055 * (abs ** (1 / 2.4)) - 0.055);
};

const relativeLuminance = (rgb: Rgba): number =>
  0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);

const wcagContrastRatio = (lumA: number, lumB: number): number => {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
};

const blendOver = (backdrop: Rgba, foreground: Rgba): Rgba => {
  const a = foreground.alpha;
  const outAlpha = a + backdrop.alpha * (1 - a);
  if (outAlpha === 0) return { r: 0, g: 0, b: 0, alpha: 0 };
  return {
    r: (foreground.r * a + backdrop.r * backdrop.alpha * (1 - a)) / outAlpha,
    g: (foreground.g * a + backdrop.g * backdrop.alpha * (1 - a)) / outAlpha,
    b: (foreground.b * a + backdrop.b * backdrop.alpha * (1 - a)) / outAlpha,
    alpha: outAlpha,
  };
};

const rgbToHsv = ({ r, g, b }: Rgba): { h: number | undefined; s: number; v: number } => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  if (d === 0) return { h: undefined, s, v: max };
  let h = max === r
    ? (g - b) / d + (g < b ? 6 : 0)
    : max === g
      ? (b - r) / d + 2
      : (r - g) / d + 4;
  h *= 60;
  return { h, s, v: max };
};

const hsvToRgb = (h: number | undefined, s: number, v: number): Rgba => {
  if (h === undefined || s === 0) return { r: v, g: v, b: v, alpha: 1 };
  const sector = (((h % 360) + 360) % 360) / 60;
  const i = Math.floor(sector);
  const f = sector - i;
  const p = v * (1 - s);
  const q = v * (1 - s * f);
  const t = v * (1 - s * (1 - f));
  switch (i % 6) {
  case 0: return { r: v, g: t, b: p, alpha: 1 };
  case 1: return { r: q, g: v, b: p, alpha: 1 };
  case 2: return { r: p, g: v, b: t, alpha: 1 };
  case 3: return { r: p, g: q, b: v, alpha: 1 };
  case 4: return { r: t, g: p, b: v, alpha: 1 };
  default: return { r: v, g: p, b: q, alpha: 1 };
  }
};

export const alphaColor = (hex: string, opacity: number): string => {
  const rgb = parseHexColor(hex);
  const alpha = clamp01(rgb.alpha * opacity);
  const r = Math.round(clamp01(rgb.r) * 255);
  const g = Math.round(clamp01(rgb.g) * 255);
  const b = Math.round(clamp01(rgb.b) * 255);
  return alpha < 1
    ? `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(6))})`
    : `rgb(${r}, ${g}, ${b})`;
};

export const blendHex = (hex: string, alpha: number, backdrop: string): string => {
  const parsed = parseHexColor(hex);
  const foreground: Rgba = { ...parsed, alpha: parsed.alpha * alpha };
  const mixed = blendOver(parseHexColor(backdrop), foreground);
  if (mixed.alpha < 1) throw new TypeError('Hex blending requires an opaque backdrop');
  return formatHexRgb(mixed.r, mixed.g, mixed.b).toUpperCase();
};

// WCAG 2.2 requires at least 4.5:1 contrast for normal text.
// https://www.w3.org/TR/WCAG22/#contrast-minimum
const TEXT_CONTRAST_FLOOR = 4.5;
const BLACK_LUM = 0;
const WHITE_LUM = 1;

/**
 * The nearest tone of `hex` that reads as text on `surface`. Hue is held fixed
 * because it carries the upstream's identity; value moves first because it costs
 * the least recognition, and saturation gives way only where value alone cannot
 * reach the floor.
 */
export const readableTone = (hex: string, surface: string): string => {
  const rgb = parseHexColor(hex);
  const surfaceRgb = parseHexColor(surface);
  if (surfaceRgb.alpha < 1) {
    throw new TypeError('Readable tone requires an opaque surface');
  }
  const surfaceLum = relativeLuminance(surfaceRgb);
  const paintedRgb = blendOver(surfaceRgb, rgb);
  if (wcagContrastRatio(relativeLuminance(paintedRgb), surfaceLum) >= TEXT_CONTRAST_FLOOR) return hex;

  const opaqueHex = formatHexRgb(rgb.r, rgb.g, rgb.b).toUpperCase();
  if (wcagContrastRatio(relativeLuminance(parseHexColor(opaqueHex)), surfaceLum) >= TEXT_CONTRAST_FLOOR) return opaqueHex;

  const { h, s, v } = rgbToHsv(rgb);
  // Which extreme actually clears the floor, not whether the surface is light:
  // between luminance 0.183 and 0.5 white misses the floor while black clears
  // it, so a lightness test would search the direction that cannot arrive.
  const darken = wcagContrastRatio(BLACK_LUM, surfaceLum) > wcagContrastRatio(WHITE_LUM, surfaceLum);
  const STEPS = 100;

  for (let saturation = s; saturation >= 0; saturation -= 0.1) {
    // Luminance is monotonic along the chosen HSV value direction, so this
    // finds the same first rung as a linear walk of all 100.
    let first = 1;
    let last = STEPS;
    let readable: string | undefined;
    while (first <= last) {
      const step = Math.floor((first + last) / 2);
      const value = darken ? v * (1 - step / STEPS) : v + (1 - v) * (step / STEPS);
      const candidate = hsvToRgb(h, saturation, value);
      const candidateHex = formatHexRgb(candidate.r, candidate.g, candidate.b).toUpperCase();
      if (wcagContrastRatio(relativeLuminance(parseHexColor(candidateHex)), surfaceLum) >= TEXT_CONTRAST_FLOOR) {
        readable = candidateHex;
        last = step - 1;
      } else {
        first = step + 1;
      }
    }
    if (readable) return readable;
  }
  // Reachable: the saturation ladder stops short of zero unless the saturation is
  // a multiple of a tenth. The extreme always clears -- a surface's ratios against
  // black and white multiply to exactly 21, so the larger is never below 4.58.
  return darken ? '#000000' : '#FFFFFF';
};
