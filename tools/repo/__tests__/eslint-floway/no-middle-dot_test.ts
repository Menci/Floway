import { describe, expect, it } from 'vitest';

import { flowayEslintPlugin } from '../../src/eslint-floway/index.ts';
import { lintFlowayRuleWithRepoConfig, type LintCase } from './harness.ts';

const appFile = 'web/app/src/__no-middle-dot-fixture__.tsx';
const localeFile = 'web/app/src/i18n/locales/__no-middle-dot-fixture__.ts';
const upstreamWebFile = 'upstreams/copilot/web/src/__no-middle-dot-fixture__.tsx';

describe('floway/no-middle-dot ESLint rule', () => {
  it('blocks middle dot characters and encodings across production web files while permitting non-UI scopes and legitimate characters', () => {
    const blockedCases: Array<LintCase & { readonly label: string }> = [
      {
        label: 'literal middle dot in locale string',
        filePath: localeFile,
        code: "export const copy = { label: 'Call 1 of 2 \u00b7 POST 200' };",
      },
      {
        label: 'unicode escape in string literal',
        filePath: appFile,
        code: "export const sep = '\\u00b7';",
      },
      {
        label: 'hex escape in string literal',
        filePath: appFile,
        code: "export const sep = '\\xb7';",
      },
      {
        label: 'unicode code point escape in string literal',
        filePath: appFile,
        code: "export const sep = '\\u{b7}';",
      },
      {
        label: 'template literal with middle dot',
        filePath: appFile,
        code: 'export const fmt = (a: string, b: string) => `${a} \u00b7 ${b}`;',
      },
      {
        label: 'String.raw with middle dot',
        filePath: appFile,
        code: 'export const sep = String.raw`a \u00b7 b`;',
      },
      {
        label: 'JSX text with literal middle dot',
        filePath: appFile,
        code: 'export const View = () => <span>a \u00b7 b</span>;',
      },
      {
        label: 'JSX text with named HTML entity &middot;',
        filePath: appFile,
        code: 'export const View = () => <span>a &middot; b</span>;',
      },
      {
        label: 'JSX text with decimal HTML entity &#183;',
        filePath: appFile,
        code: 'export const View = () => <span>a &#183; b</span>;',
      },
      {
        label: 'JSX text with hex HTML entity &#xB7;',
        filePath: appFile,
        code: 'export const View = () => <span>a &#xB7; b</span>;',
      },
      {
        label: 'JSX attribute with &middot;',
        filePath: appFile,
        code: 'export const View = () => <span title="a &middot; b" />;',
      },
      {
        label: 'katakana middle dot lookalike U+30FB',
        filePath: upstreamWebFile,
        code: "export const label = 'Alpha \u30fb Beta';",
      },
      {
        label: 'halfwidth katakana middle dot U+FF65',
        filePath: appFile,
        code: "export const label = 'Alpha \uff65 Beta';",
      },
      {
        label: 'hyphenation point U+2027',
        filePath: appFile,
        code: "export const label = 'Alpha \u2027 Beta';",
      },
      {
        label: 'bullet operator U+2219',
        filePath: appFile,
        code: "export const label = 'Alpha \u2219 Beta';",
      },
      {
        label: 'dot operator U+22C5 and &sdot;',
        filePath: appFile,
        code: "export const label = 'Alpha &sdot; Beta';",
      },
      {
        label: 'CSS-in-TS multiline content escape',
        filePath: 'web/ui/src/__no-middle-dot-fixture__.css.ts',
        code: `
          export const css = \`
            .sep::after {
              color: inherit;
              content: "\\\\00b7";
            }
          \`;
        `,
      },
      {
        label: 'UnoCSS arbitrary content utility escape',
        filePath: appFile,
        code: `export const View = () => <span className="after:content-['\\00b7']" />;`,
      },
      {
        label: 'Griffel style object content escape',
        filePath: appFile,
        code: `export const styles = { sep: { '::after': { content: '"\\\\b7"' } } };`,
      },
      {
        label: 'String.fromCharCode(0xb7)',
        filePath: appFile,
        code: 'export const sep = String.fromCharCode(0xb7);',
      },
      {
        label: 'String.fromCodePoint(183)',
        filePath: appFile,
        code: 'export const sep = String.fromCodePoint(183);',
      },
    ];

    const validCases: LintCase[] = [
      {
        filePath: appFile,
        code: `
          export const mask = '••••••••';
          export const ellipsis = 'Loading…';
          export const parens = 'Call 1 of 2 (POST 200)';
          export const wordBoundary = '\\\\b7\\\\b';
          export const otherCodePoint = '.x::after { content: "\\\\00b70"; }';
          export const commented = '/* content: "\\\\00b7" */ .x { color: red; }';
          export const stripRegex = /\\u00b7/g;
          export const letter = String.fromCharCode(65);
        `,
      },
      {
        filePath: 'web/app/__tests__/components/models/info-badges_test.tsx',
        code: `
          export const check = (text: string) => text.includes('\u00b7');
        `,
      },
      {
        filePath: 'upstreams/copilot/web/__tests__/copy_test.tsx',
        code: `
          export const check = (text: string) => text.includes('\u00b7');
        `,
      },
      {
        filePath: 'gateway/data-plane/src/__no-middle-dot-fixture__.ts',
        code: `
          export const raw = 'server text \u00b7 untouched';
        `,
      },
    ];

    const results = lintFlowayRuleWithRepoConfig(
      'no-middle-dot',
      flowayEslintPlugin.rules['no-middle-dot'].meta.messages,
      [...blockedCases, ...validCases],
    );

    for (let i = 0; i < blockedCases.length; i += 1) {
      const result = results[i]!;
      expect(result.fatalMessages, `blocked case #${i} (${blockedCases[i]!.label}) parse errors`).toEqual([]);
      expect(result.messageIds, `blocked case #${i} (${blockedCases[i]!.label})`).toEqual(['middleDot']);
    }

    for (let i = 0; i < validCases.length; i += 1) {
      const result = results[blockedCases.length + i]!;
      expect(result.fatalMessages, `valid case #${i} (${validCases[i]!.filePath}) parse errors`).toEqual([]);
      expect(result.messageIds, `valid case #${i} (${validCases[i]!.filePath})`).toEqual([]);
    }
  }, 30_000);
});
