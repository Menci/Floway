import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import UnoCSS from '@unocss/postcss';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

import { assertMonospaceCss } from '../css-compatibility';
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

const layers = [criticalCss, winuiCss];
const webAppDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('the stylesheet layers', () => {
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
    // Comment prose from `.css.ts` modules must stay excluded.
    expect(result.css).not.toContain('shrink-to-fit');
    // `.font-mono` belongs to winuiCss rather than UnoCSS.
    expect(result.css).not.toContain('.font-mono{');
    expect(() => assertMonospaceCss('global.css', result.css)).not.toThrow();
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
