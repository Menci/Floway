import postcss from 'postcss';
import postcssColorFunctionalNotation from 'postcss-color-functional-notation';
import postcssColorHexAlpha from 'postcss-color-hex-alpha';
import stylelint from 'stylelint';

// Vite documents Chrome 61 as the CSS target that prevents alpha colors from
// being emitted with the unsupported #RGBA notation.
// https://vite.dev/config/build-options.html#build-csstarget
export const legacyCssBuild = {
  cssMinify: 'esbuild',
  cssTarget: 'chrome61',
} as const;

export const legacyCssPostCssPlugins = () => [
  postcssColorHexAlpha(),
  postcssColorFunctionalNotation({ enableProgressiveCustomProperties: false }),
];

const legacyCssConfig = {
  rules: {
    'color-hex-alpha': 'never',
    'color-function-notation': 'legacy',
    'function-disallowed-list': ['hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'],
  },
} as const satisfies stylelint.Config;

const MONO_FONT_DECL_RE = /fontFamilyMonospace|\b(?:ui-)?monospace\b|\b(?:Meslo|Consolas|Menlo|SFMono|Courier)\b/i;
const VALID_MONO_FONT_SIZE_RE = /^(?:var\(--floway-font-size-mono-[a-z0-9-]+\)|calc\([^)]*\s-\s*1px\))$/i;
const CANONICAL_MONO_SELECTOR_RE = /^(?:code|kbd|pre|samp|\.font-mono(?:\s+(?:button|input|select|textarea|\.fui-Tag__primaryText))?|\[data-winui-font=['"]?monospace['"]?\]|\.mono-display)$/;
const SEMANTIC_MONO_TAG_SUBJECT_RE = /(?:^|[\s>+~])(?:code|kbd|pre|samp)(?:$|[:.[#])/;
// Monaco Editor's vendored widget stylesheets (hover, parameter hints, token
// inspector) inherit the editor's configured fontSize (set via monoEditorFont)
// and declare only `font-family: var(--monaco-monospace-font)`.
const MONACO_INTERNAL_WIDGET_RE = /^\.monaco-editor\b/;

/**
 * Verifies every emitted CSS stylesheet against the monospace-minus-1px rule:
 * no non-`@font-face` rule may declare a monospace `font-family` unless it
 * pairs a `-1px` `font-size` declaration (`var(--floway-font-size-mono-*)` or
 * `calc(... - 1px)`) or belongs to the canonical monospace stylesheet whose
 * sibling rules apply `calc(1em - 1px)` / `--floway-font-size-mono-*`.
 */
export const assertMonospaceCss = (fileName: string, css: string): void => {
  const root = postcss.parse(css, { from: fileName });
  let hasCanonicalRelativeSizing = false;
  const problems: string[] = [];

  root.walkRules(rule => {
    let parent = rule.parent;
    while (parent && parent.type !== 'root') {
      if (parent.type === 'atrule' && parent.name.toLowerCase() === 'font-face') return;
      parent = parent.parent;
    }

    let setsMonoFamily = false;
    let fontSizeValue: string | null = null;
    rule.walkDecls(decl => {
      const prop = decl.prop.toLowerCase();
      if ((prop === 'font-family' || prop === 'font') && MONO_FONT_DECL_RE.test(decl.value)) {
        setsMonoFamily = true;
      } else if (prop === 'font-size') {
        fontSizeValue = decl.value.trim();
      }
    });

    if (fontSizeValue !== null && VALID_MONO_FONT_SIZE_RE.test(fontSizeValue)) {
      if (rule.selectors.some(sel => sel.trim() === '.font-mono')) {
        hasCanonicalRelativeSizing = true;
      }
    }

    if (!setsMonoFamily) return;
    if (fontSizeValue !== null && VALID_MONO_FONT_SIZE_RE.test(fontSizeValue)) return;

    if (fontSizeValue === null) {
      const governedByMonoCss = rule.selectors.every(sel => {
        const trimmed = sel.trim();
        return CANONICAL_MONO_SELECTOR_RE.test(trimmed)
          || SEMANTIC_MONO_TAG_SUBJECT_RE.test(trimmed)
          || MONACO_INTERNAL_WIDGET_RE.test(trimmed);
      });
      if (governedByMonoCss) return;
    }

    const loc = rule.source?.start ? `${rule.source.start.line}:${rule.source.start.column}` : '0:0';
    const sizeNote = fontSizeValue ? ` (found font-size: ${fontSizeValue})` : '';
    problems.push(
      `${fileName}:${loc} (${rule.selector}): declares monospace font-family without a -1px font-size${sizeNote}`,
    );
  });

  if (problems.length > 0) {
    throw new Error(`Monospace CSS rules violating the -1px invariant reached the browser boundary:\n${problems.join('\n')}`);
  }
  // If this stylesheet ships canonical `.font-mono` font-family declarations,
  // ensure its companion `calc(1em - 1px)` rule is present in the same sheet.
  let shipsCanonicalFontMono = false;
  root.walkRules(rule => {
    if (!rule.selectors.some(sel => sel.trim() === '.font-mono')) return;
    rule.walkDecls(decl => {
      if (decl.prop.toLowerCase() === 'font-family' && MONO_FONT_DECL_RE.test(decl.value)) {
        shipsCanonicalFontMono = true;
      }
    });
  });
  if (shipsCanonicalFontMono && !hasCanonicalRelativeSizing) {
    throw new Error(`${fileName}: declares .font-mono font-family without its companion -1px font-size rule.`);
  }
};

export const assertLegacyCss = async (fileName: string, css: string): Promise<void> => {
  const result = await stylelint.lint({ code: css, codeFilename: fileName, config: legacyCssConfig });
  if (!result.errored) return;
  const problems = result.results.flatMap(({ invalidOptionWarnings, parseErrors, warnings }) => [
    ...invalidOptionWarnings.map(warning => `${fileName}: ${warning.text}`),
    ...parseErrors.map(error => `${fileName}:${error.line}:${error.column}: ${error.text}`),
    ...warnings.map(warning => `${fileName}:${warning.line}:${warning.column}: ${warning.text}`),
  ]);
  throw new Error(`Unsupported CSS reached the browser boundary:\n${problems.join('\n')}`);
};
