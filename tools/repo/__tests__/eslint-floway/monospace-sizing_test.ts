import { describe, expect, it } from 'vitest';

import { flowayEslintPlugin } from '../../src/eslint-floway/index.ts';
import { lintFlowayRuleWithRepoConfig, type LintCase } from './harness.ts';

const appFile = 'web/app/src/__monospace-lint-fixture__.tsx';

describe('floway/monospace-sizing ESLint rule', () => {
  it('blocks every pattern that bypasses or breaks the -1px monospace invariant and permits compliant patterns', () => {
    const blockedCases: Array<LintCase & { readonly expected: string }> = [
      {
        filePath: appFile,
        code: `
          const styles = { textMetrics: { fontFamily: 'var(--fontFamilyMonospace)', fontSize: 'var(--fontSizeBase300)' } };
          export { styles };
        `,
        expected: 'rawFontFamily',
      },
      {
        filePath: appFile,
        code: `
          const styles = { matchedSlug: { fontFamily: 'var(--fontFamilyMonospace)' } };
          export { styles };
        `,
        expected: 'rawFontFamily',
      },
      {
        filePath: appFile,
        code: `
          import { monoTextStyle } from '@floway-dev/web-winui';
          export const styles = { cell: { ...monoTextStyle(300), fontSize: '14px' } };
        `,
        expected: 'overrideFontSize',
      },
      {
        filePath: appFile,
        code: `
          export const css = '.code { font-family: var(--fontFamilyMonospace); }';
        `,
        expected: 'rawCssMonospace',
      },
      {
        filePath: appFile,
        code: `
          export const css = \`.code { font-family: monospace; }\`;
        `,
        expected: 'rawCssMonospace',
      },
      {
        filePath: appFile,
        code: `
          import * as monaco from 'monaco-editor';
          export const init = (el: HTMLElement) => monaco.editor.create(el, { fontSize: 13 });
        `,
        expected: 'rawMonacoFont',
      },
      {
        filePath: appFile,
        code: `
          export const View = () => <pre className="font-mono text-xs">err</pre>;
        `,
        expected: 'conflictingSizeClass',
      },
      {
        filePath: appFile,
        code: `
          export const View = () => <span className="font-mono text-[var(--fontSizeBase200)]">err</span>;
        `,
        expected: 'conflictingSizeClass',
      },
      {
        filePath: appFile,
        code: `
          export const View = () => <span className="font-[monospace]">id</span>;
        `,
        expected: 'arbitraryMonoClass',
      },
      {
        filePath: appFile,
        code: `
          export const View = () => <span className="font-mono mono-size-xs">id</span>;
        `,
        expected: 'obsoleteMonoSizeClass',
      },
      {
        filePath: appFile,
        code: `
          export const View = () => <code style={{ fontSize: '14px' }}>id</code>;
        `,
        expected: 'inlineMonoFontSize',
      },
      {
        filePath: appFile,
        code: `
          export const View = ({ TableCellLayout, Text }: any) => (
            <TableCellLayout description={<Text className="font-mono">alias</Text>}>
              title
            </TableCellLayout>
          );
        `,
        expected: 'unsizedTableCellDescriptionText',
      },
    ];

    const validCases: LintCase[] = [
      {
        filePath: appFile,
        code: `
          import { monoTextStyle } from '@floway-dev/web-winui';
          export const styles = { input: { ...monoTextStyle(300), lineHeight: '32px' } };
        `,
      },
      {
        filePath: appFile,
        code: `
          import * as monaco from 'monaco-editor';
          import { monoEditorFont } from '@floway-dev/web-winui';
          export const init = (el: HTMLElement) => monaco.editor.create(el, { ...monoEditorFont(300), minimap: { enabled: false } });
        `,
      },
      {
        filePath: appFile,
        code: `
          export const View = ({ Text, TableCellLayout }: any) => (
            <div>
              <Text size={200} className="text-fui-fg2 font-mono">err</Text>
              <Text size={100} font="monospace">+12ms</Text>
              <div className="text-fui-base200"><pre>ok</pre></div>
              <TableCellLayout description={<Text size={200} className="font-mono">alias</Text>}>
                <Text className="font-mono">primary</Text>
              </TableCellLayout>
            </div>
          );
        `,
      },
      {
        filePath: 'web/ui/src/http-badge.tsx',
        code: `
          export const styles = { root: { fontFamily: 'var(--fontFamilyMonospace)' } };
        `,
      },
    ];

    const results = lintFlowayRuleWithRepoConfig(
      'monospace-sizing',
      flowayEslintPlugin.rules['monospace-sizing'].meta.messages,
      [...blockedCases, ...validCases],
    );

    for (let i = 0; i < blockedCases.length; i += 1) {
      const result = results[i]!;
      expect(result.fatalMessages, `blocked case #${i} parse errors`).toEqual([]);
      expect(result.messageIds, `blocked case #${i} (${blockedCases[i]!.expected})`).toContain(blockedCases[i]!.expected);
    }

    for (let i = 0; i < validCases.length; i += 1) {
      const result = results[blockedCases.length + i]!;
      expect(result.fatalMessages, `valid case #${i} parse errors`).toEqual([]);
      expect(result.messageIds, `valid case #${i} (${validCases[i]!.filePath})`).toEqual([]);
    }
  }, 30_000);
});
