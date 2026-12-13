import { monospaceStack } from '../../font-stacks';
import {
  MONO_DISPLAY_METRICS,
  MONO_RAMP,
  MONO_TYPE_STEPS,
  monoFontSizeVar,
  monoLineHeightVar,
} from '../../monospace-scale';

const rootTokens = [
  ...MONO_TYPE_STEPS.flatMap(step => [
    `  ${monoFontSizeVar(step)}: ${MONO_RAMP[step].fontSizePx}px;`,
    `  ${monoLineHeightVar(step)}: ${MONO_RAMP[step].lineHeightPx}px;`,
  ]),
  `  --floway-font-size-mono-display: ${MONO_DISPLAY_METRICS.fontSizePx}px;`,
  `  --floway-line-height-mono-display: ${MONO_DISPLAY_METRICS.lineHeightPx}px;`,
].join('\n');

// Fluent defines `--fontSizeBase*` and `--lineHeightBase*` on `.fui-FluentProvider`
// rather than `:root`. Re-binding the ramp tokens on `.fui-FluentProvider` lets
// `calc(var(--fontSizeBase*) - 1px)` resolve against the active theme instead of
// becoming invalid at computed-value time on `:root`, while `:root` keeps concrete
// pixel fallbacks for elements rendered outside a provider (such as ErrorShell).
const providerTokens = MONO_TYPE_STEPS.flatMap(step => [
  `  ${monoFontSizeVar(step)}: calc(var(${MONO_RAMP[step].baseFontSizeToken}) - 1px);`,
  `  ${monoLineHeightVar(step)}: var(${MONO_RAMP[step].baseLineHeightToken});`,
]).join('\n');

const textSizeRules = MONO_TYPE_STEPS.map(step => `[data-winui-text-size='${step}'].font-mono,
[data-winui-text-size='${step}'][data-winui-font='monospace'],
code[data-winui-text-size='${step}'],
kbd[data-winui-text-size='${step}'],
pre[data-winui-text-size='${step}'],
samp[data-winui-text-size='${step}'] {
  font-size: var(${monoFontSizeVar(step)}) !important;
  line-height: var(${monoLineHeightVar(step)}) !important;
}`).join('\n\n');

// The monospace ramp. WinUI states none, so nothing here transcribes: monospace
// runs one pixel under whatever the same position would be set at were it not
// monospace, paired with that position's proportional leading so a mono cell
// lines up with the ordinary text in the same row.
//
// Plain elements (`code`, `kbd`, `samp`, `pre`, `.font-mono`, and
// `[data-winui-font='monospace']`) step down relative to their inherited size
// via `calc(1em - 1px)`. Nested monospace descendants inherit so compound
// controls and `<pre><code>` blocks never step down per level.
//
// Fluent typography and sized controls declare their own proportional size on
// the root element, where `1em` would read the parent instead of the control's
// step. `appearance.ts` stamps `data-winui-text-size` (the numeric ramp step
// 100..1000) onto those controls so the rules below map every step directly to
// its `base - 1px` token.
export const monospaceCss = `
:root {
${rootTokens}
}

.fui-FluentProvider {
${providerTokens}
}

code,
kbd,
pre,
samp {
  font-family: var(--fontFamilyMonospace, ${monospaceStack});
}

/* Inline code is never a boxed token: WinUI has no inline-code chip, and a
   background plus a border plus its own foreground turns a word in a sentence
   into a control. A \`pre\` states a surface only where it is a framed block --
   web/ui/src/code-block.tsx -- not merely because it is preformatted.

   \`:where()\` contributes no specificity, so the size is marked important so
   inline code beats Griffel atoms on surrounding or styled elements. */
:where(code, kbd, samp) {
  font-size: calc(1em - 1px) !important;
  background-color: transparent;
  color: inherit;
}

pre,
.font-mono,
[data-winui-font='monospace'] {
  font-size: calc(1em - 1px) !important;
}

.font-mono,
.font-mono button,
.font-mono input,
.font-mono select,
.font-mono textarea,
.font-mono .fui-Tag__primaryText,
[data-winui-font='monospace'],
.mono-display {
  font-family: var(--fontFamilyMonospace, ${monospaceStack}) !important;
}

pre :where(code, kbd, samp, pre),
.font-mono :where(button, input, select, textarea, .fui-Tag__primaryText, code, kbd, pre, samp),
[data-winui-font='monospace'] :where(button, input, select, textarea, .fui-Tag__primaryText, code, kbd, pre, samp),
.font-mono .font-mono,
.font-mono [data-winui-font='monospace'],
[data-winui-font='monospace'] .font-mono,
[data-winui-font='monospace'] [data-winui-font='monospace'],
pre .font-mono,
pre [data-winui-font='monospace'] {
  font-size: inherit !important;
}

${textSizeRules}

.mono-display.mono-display {
  font-size: var(--floway-font-size-mono-display) !important;
  line-height: var(--floway-line-height-mono-display) !important;
}
`;
