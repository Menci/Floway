import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import UnoCSS from '@unocss/postcss';
import postcss from 'postcss';
import { preprocessCSS, resolveConfig } from 'vite';
import { describe, expect, it } from 'vitest';

import { assertLegacyCss, assertMonospaceCss } from '../css-compatibility';
import postCssConfig from '../postcss.config';
import { criticalCss } from '../src/critical.css';
import { winuiCss } from '../src/winui.css';

// A stylesheet module that reaches neither aggregator paints nothing, and
// nothing else in the app would notice: the modules are strings, so a missing
// entry in a barrel is neither a type error nor a runtime one. The glob matches
// the tree rather than a list of names, so adding a stylesheet and forgetting
// the barrel fails here. `critical.css.ts` and `winui.css.ts` are themselves
// aggregators, so they are the modules excluded.
const stylesheetModules = import.meta.glob<Record<string, unknown>>(
  [
    '../src/**/*.css.ts',
    '../../winui/src/**/*.css.ts',
    '../../ui/src/**/*.css.ts',
    '../../ui-text-editor/src/**/*.css.ts',
    '!../src/critical.css.ts',
    '!../src/winui.css.ts',
  ],
  { eager: true },
);

const plainCssFiles = import.meta.glob<string>(
  [
    '../src/**/*.css',
    '../../winui/src/**/*.css',
    '../../ui/src/**/*.css',
    '../../charts/src/**/*.css',
    '../../ui-text-editor/src/**/*.css',
    '../../../upstreams/*/web/src/**/*.css',
    '!../src/global.css',
  ],
  { query: '?raw', import: 'default', eager: true },
);

const layers = [criticalCss, winuiCss];
const testDir = dirname(fileURLToPath(import.meta.url));
const webAppDir = resolve(testDir, '..');

// Stylesheets loaded strictly behind a dynamic `import()` so Vite keeps them
// mounted permanently once fetched, outside React Router's `<Links />` route
// unmount cycle.
const dynamicLazyCssFiles = new Set([
  resolve(webAppDir, '../ui/src/scroll-area.css'),
  resolve(webAppDir, '../ui-text-editor/src/overlay.css'),
]);

const resolveRootCssImport = (specifier: string): string => {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return resolve(webAppDir, 'src', specifier);
  }
  const webUiMatch = /^@floway-dev\/web-ui\/(.+\.css)$/u.exec(specifier);
  if (webUiMatch) return resolve(webAppDir, '../ui/src', webUiMatch[1]!);
  throw new Error(`Unrecognized root.tsx CSS import specifier: ${specifier}`);
};

describe('the stylesheet layers', () => {
  it('keeps the lazy scrollbar host display rule below the collapsed Fluent listbox styles', async () => {
    const file = resolve(webAppDir, '../ui/src/scroll-area.css');
    const config = await resolveConfig({ configFile: false, root: webAppDir }, 'build');
    const { code } = await preprocessCSS(readFileSync(file, 'utf8'), file, config);
    const hostDisplays: string[] = [];
    postcss.parse(code).walkRules(/\[data-overlayscrollbars~=["']?host["']?\]/u, rule => {
      rule.walkDecls('display', declaration => {
        hostDisplays.push(declaration.value);
        expect(declaration.important).toBeFalsy();
        expect(rule.parent).toMatchObject({ type: 'atrule', name: 'layer' });
      });
    });
    expect(hostDisplays).toContain('flex');
  });

  it('carry every rule the source tree declares', () => {
    expect(Object.keys(stylesheetModules).length).toBeGreaterThan(0);

    for (const [path, exports] of Object.entries(stylesheetModules)) {
      const stylesheets = Object.entries(exports).filter(([key]) => key.endsWith('Css'));
      expect(stylesheets.length, `${path} exports no stylesheet`).toBe(1);

      // A module that builds its rules from arguments is reached through its
      // caller, and the caller's own export is what gets checked here.
      for (const [key, css] of stylesheets) {
        if (typeof css !== 'string') continue;
        expect(layers.some(layer => layer.includes(css)), `${path} ${key}`).toBe(true);
      }
    }
  });

  it('emit UnoCSS utilities from web/app, sibling web packages, and upstreams/*/web while excluding .css.ts prose', async () => {
    const globalCssPath = resolve(webAppDir, 'src/global.css');
    const globalCss = readFileSync(globalCssPath, 'utf8');
    const result = await postcss([UnoCSS({ cwd: webAppDir })]).process(globalCss, { from: globalCssPath });

    // `dashboard-page` is referenced only under `web/app/src`; sibling and
    // upstream web classes verify every workspace UI package is scanned in the
    // same pass.
    const dependencyFiles = result.messages
      .filter((m): m is typeof m & { file: string } => m.type === 'dependency' && typeof m.file === 'string')
      .map(m => m.file);
    expect(dependencyFiles.some(file => file.includes('/web/app/src/'))).toBe(true);
    expect(dependencyFiles.some(file => file.includes('/web/ui/src/'))).toBe(true);
    expect(dependencyFiles.some(file => file.includes('/web/charts/src/'))).toBe(true);
    expect(dependencyFiles.some(file => file.includes('/web/ui-text-editor/src/'))).toBe(true);
    expect(dependencyFiles.some(file => file.includes('/upstreams/core/web/src/'))).toBe(true);
    expect(dependencyFiles.some(file => /\/upstreams\/(?!core\/)[^/]+\/web\/src\//.test(file))).toBe(true);
    expect(dependencyFiles.some(file => file.endsWith('.css.ts'))).toBe(false);

    expect(result.css).toContain('.dashboard-page{');
    expect(result.css).toContain('.mx-\\[4px\\]{');
    expect(result.css).toContain('.w-\\[min\\(320px\\,calc\\(100vw-32px\\)\\)\\]{');
    expect(result.css).toContain('.tracking-\\[0\\.25em\\]{');
    // Comment prose, Griffel makeStyles values, and non-class identifiers must
    // stay excluded by the AST class extractor.
    expect(result.css).not.toContain('shrink-to-fit');
    expect(result.css).not.toContain('.p50{');
    expect(result.css).not.toContain('.table{');
    expect(result.css).not.toContain('.-border{');
    expect(result.css).not.toContain('.\\!truncate{');
    expect(result.css).not.toContain('--un-rotate');
    // Direct single-declaration rules replace presetWind3's `--un-*` composites.
    expect(result.css).toContain('.tabular-nums{font-variant-numeric:tabular-nums;}');
    expect(result.css).toContain('.proportional-nums{font-variant-numeric:proportional-nums;}');
    expect(result.css).toContain('.rotate-180{transform:rotate(180deg);}');
    // Inline-only `.truncate` clips horizontally without slicing tall glyphs vertically.
    expect(result.css).toContain('.truncate{overflow-x:clip;overflow-y:visible;text-overflow:ellipsis;white-space:nowrap;}');
    // `.font-mono` belongs to winuiCss rather than UnoCSS.
    expect(result.css).not.toContain('.font-mono{');
    expect(() => assertMonospaceCss('global.css', result.css)).not.toThrow();
  });

  it('registers every non-lazy plain CSS file in root.tsx after winui.css and keeps all plain CSS compliant', async () => {
    const discovered = Object.entries(plainCssFiles).map(([relPath, raw]) => ({
      filePath: resolve(testDir, relPath),
      raw,
    }));
    expect(discovered.length).toBeGreaterThan(0);

    const rootSource = readFileSync(resolve(webAppDir, 'src/root.tsx'), 'utf8');
    const rootCssImports = [...rootSource.matchAll(/^import\s+['"]([^'"]+\.css)['"];$/gmu)].map(match => match[1]!);
    const globalIndex = rootCssImports.indexOf('./global.css');
    const winuiIndex = rootCssImports.indexOf('virtual:floway-winui.css');
    expect(globalIndex).toBeGreaterThanOrEqual(0);
    expect(winuiIndex).toBeGreaterThan(globalIndex);

    const rootFeatureCssFiles = new Set(
      rootCssImports
        .slice(winuiIndex + 1)
        .map(resolveRootCssImport),
    );

    for (const { filePath, raw } of discovered) {
      const processed = await postcss(postCssConfig.plugins).process(raw, { from: filePath });
      await assertLegacyCss(filePath, processed.css);
      assertMonospaceCss(filePath, processed.css);

      const inRoot = rootFeatureCssFiles.has(filePath);
      const isDynamicLazy = dynamicLazyCssFiles.has(filePath);
      expect(
        inRoot !== isDynamicLazy,
        `${filePath} must be imported from web/app/src/root.tsx after virtual:floway-winui.css (or declared as dynamic-lazy)`,
      ).toBe(true);
    }
  });

  it('consolidates :root and dark-scheme custom property blocks through PostCSS without duplicating light values', async () => {
    const processed = await postcss(postCssConfig.plugins).process(winuiCss, { from: resolve(webAppDir, 'src/winui.css.ts') });
    await assertLegacyCss('winui.css', processed.css);
    assertMonospaceCss('winui.css', processed.css);
    const root = postcss.parse(processed.css);
    let topLevelCustomPropRoots = 0;
    let darkCustomPropRoots = 0;
    root.each(node => {
      if (node.type === 'rule' && node.selector.trim() === ':root') {
        const allCustom = node.nodes.every(n => n.type === 'comment' || (n.type === 'decl' && n.prop.startsWith('--')));
        if (allCustom) topLevelCustomPropRoots++;
      }
      if (node.type === 'atrule' && node.name === 'media' && node.params.includes('prefers-color-scheme: dark')) {
        if (node.nodes?.length === 1 && node.nodes[0]?.type === 'rule' && node.nodes[0].selector.trim() === ':root') {
          darkCustomPropRoots++;
        }
      }
    });
    expect(topLevelCustomPropRoots).toBe(1);
    expect(darkCustomPropRoots).toBe(1);
  });

  it('passes assertMonospaceCss on winuiCss and rejects raw unreduced monospace rules', () => {
    expect(() => assertMonospaceCss('winui.css', winuiCss)).not.toThrow();
    expect(() => assertMonospaceCss('valid.css', `
      @font-face { font-family: 'Meslo LG S'; src: url('/font.woff2'); }
      .editor { font-family: var(--fontFamilyMonospace); font-size: var(--floway-font-size-mono-300); }
      .inline { font-family: var(--fontFamilyMonospace); font-size: calc(1em - 1px); }
      .monaco-hover code { font-family: var(--monaco-monospace-font); }
      .monaco-editor .tokens-inspect-widget .tm-token { font-family: var(--monaco-monospace-font); }
    `)).not.toThrow();

    expect(() => assertMonospaceCss('monaco-explicit-size.css', `
      .monaco-editor .tokens-inspect-widget .tm-token { font-family: var(--monaco-monospace-font); font-size: 14px; }
    `)).toThrow(/font-size: 14px/);

    expect(() => assertMonospaceCss('raw-family.css', `
      .leak { font-family: var(--fontFamilyMonospace); }
    `)).toThrow(/Monospace CSS rules violating the -1px invariant/);

    expect(() => assertMonospaceCss('full-size.css', `
      .leak { font-family: var(--fontFamilyMonospace); font-size: var(--fontSizeBase300); }
    `)).toThrow(/font-size: var\(--fontSizeBase300\)/);

    expect(() => assertMonospaceCss('pixel-size.css', `
      .leak { font-family: monospace; font-size: 14px; }
    `)).toThrow(/font-size: 14px/);

    expect(() => assertMonospaceCss('orphan-font-mono.css', `
      .font-mono { font-family: var(--fontFamilyMonospace); }
    `)).toThrow(/without its companion -1px font-size rule/);
  });
});
