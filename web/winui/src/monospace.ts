import { monospaceStack } from './font-stacks';
import {
  MONO_RAMP,
  monoCss,
  monoFontSizeVar,
  monoLineHeightVar,
  type MonoTypeStep,
} from './monospace-scale';

export { monoCss, type MonoTypeStep };

/**
 * Griffel / React style properties for monospace text at a given proportional
 * type-ramp step. Always pairs `--fontFamilyMonospace` with the step's `-1px`
 * font size and matching proportional line height.
 */
export const monoTextStyle = (step: MonoTypeStep = 300) => ({
  fontFamily: 'var(--fontFamilyMonospace)',
  fontSize: `var(${monoFontSizeVar(step)})`,
  lineHeight: `var(${monoLineHeightVar(step)})`,
}) as const;

/**
 * Font options for DOM/canvas code editors (such as Monaco) that require a
 * resolved font stack and numeric pixel size rather than CSS custom properties.
 */
export const monoEditorFont = (step: MonoTypeStep = 300): {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly lineHeight: number;
} => ({
  fontFamily: monospaceStack,
  fontSize: MONO_RAMP[step].fontSizePx,
  lineHeight: MONO_RAMP[step].lineHeightPx,
});
