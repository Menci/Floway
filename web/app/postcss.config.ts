import UnoCSS from '@unocss/postcss';
import type { AtRule, Declaration, Plugin, Rule } from 'postcss';

import { legacyCssPostCssPlugins } from './css-compatibility';

const isCustomPropsOnlyRoot = (rule: Rule): boolean => {
  if (rule.selector.trim() !== ':root') return false;
  let hasDecls = false;
  for (const node of rule.nodes) {
    if (node.type === 'comment') continue;
    if (node.type !== 'decl' || !node.prop.startsWith('--')) return false;
    hasDecls = true;
  }
  return hasDecls;
};

const mergeRootDecls = (target: Rule, source: Rule): void => {
  const existing = new Map<string, Declaration>();
  target.each(node => {
    if (node.type === 'decl') existing.set(node.prop, node);
  });
  source.each(node => {
    if (node.type !== 'decl') return;
    const prev = existing.get(node.prop);
    if (prev) prev.remove();
    const cloned = node.clone();
    target.append(cloned);
    existing.set(cloned.prop, cloned);
  });
};

const isSingleRootDarkMedia = (atRule: AtRule): Rule | null => {
  if (atRule.name.toLowerCase() !== 'media') return null;
  if (atRule.params.replace(/\s+/g, ' ').trim() !== '(prefers-color-scheme: dark)') return null;
  let rootRule: Rule | null = null;
  for (const child of atRule.nodes ?? []) {
    if (child.type === 'comment') continue;
    if (child.type !== 'rule' || !isCustomPropsOnlyRoot(child)) return null;
    if (rootRule !== null) return null;
    rootRule = child;
  }
  return rootRule;
};

// Consolidates duplicate top-level `:root` custom-property blocks, dark-scheme
// `:root` custom-property blocks, and adjacent identical `@media`/`@supports`
// blocks emitted by independent CSS modules without disturbing cascade order.
const consolidateCssBlocks = (): Plugin => ({
  postcssPlugin: 'floway-consolidate-css-blocks',
  OnceExit(root) {
    let firstRoot: Rule | null = null;
    let firstDarkRoot: Rule | null = null;

    root.each(node => {
      if (node.type === 'rule' && isCustomPropsOnlyRoot(node)) {
        if (firstRoot === null) {
          firstRoot = node;
        } else {
          mergeRootDecls(firstRoot, node);
          node.remove();
        }
        return;
      }
      if (node.type === 'atrule') {
        const darkRoot = isSingleRootDarkMedia(node);
        if (darkRoot !== null) {
          if (firstDarkRoot === null) {
            firstDarkRoot = darkRoot;
          } else {
            mergeRootDecls(firstDarkRoot, darkRoot);
            node.remove();
          }
        }
      }
    });

    if (firstRoot !== null && firstDarkRoot !== null) {
      const lightValues = new Map<string, string>();
      (firstRoot as Rule).each(node => {
        if (node.type === 'decl') lightValues.set(node.prop, node.value.trim());
      });
      (firstDarkRoot as Rule).each(node => {
        if (node.type === 'decl' && lightValues.get(node.prop) === node.value.trim()) {
          node.remove();
        }
      });
    }

    // Merge consecutive identical `@media` / `@supports` blocks.
    let previousAtRule: AtRule | null = null;
    root.each(node => {
      if (node.type === 'comment') return;
      if (node.type === 'atrule' && (node.name === 'media' || node.name === 'supports')) {
        const normalizedParams = node.params.replace(/\s+/g, ' ').trim();
        if (
          previousAtRule !== null
          && previousAtRule.name === node.name
          && previousAtRule.params.replace(/\s+/g, ' ').trim() === normalizedParams
        ) {
          node.each(child => {
            previousAtRule!.append(child.clone());
          });
          node.remove();
          return;
        }
        previousAtRule = node;
        return;
      }
      previousAtRule = null;
    });
  },
});

// UnoCSS generates through PostCSS rather than `unocss/vite`, whose global mode
// emits nothing under React Router: it keys its `vite:css-post` handle by the
// top-level `build.outDir`, while React Router sets `outDir` only per
// environment (`dist/client`, `dist/server`) and opts into
// `builder.sharedConfigBuild`, which is what otherwise re-resolves the config
// per environment. The lookup misses and the layer placeholder ships as the
// entire stylesheet.
// https://github.com/unocss/unocss/issues/4990
// https://github.com/unocss/unocss/blob/e28a47c557fe179935a37a4fbeb650292d0d1d5a/packages-integrations/vite/src/modes/global/build.ts#L128-L182
//
// That plugin's per-module mode does emit, but generates one sheet per module,
// and concatenating them in module-graph order breaks the cascade: a breakpoint
// variant can land ahead of the base utility it has to override, and since a
// media query adds no specificity the base utility wins at every width. Rule
// order is a property of a single `generate()` call, which is what one PostCSS
// pass over the whole content set gives us.
//
// `cwd` resolves both uno.config.ts discovery and the `content.filesystem`
// globs, and defaults to the build process's working directory. Pinning it here
// keeps a build launched from the workspace root scanning the same files as one
// launched from this package.
// https://github.com/unocss/unocss/blob/e28a47c557fe179935a37a4fbeb650292d0d1d5a/packages-integrations/postcss/src/esm.ts#L21-L110
export default {
  plugins: [
    UnoCSS({ cwd: import.meta.dirname }),
    ...legacyCssPostCssPlugins(),
    consolidateCssBlocks(),
  ],
};
