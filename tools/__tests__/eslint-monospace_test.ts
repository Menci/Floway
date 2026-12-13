import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface LintCase {
  readonly filePath: string;
  readonly code: string;
}

interface LintCaseResult {
  readonly fatalMessages: string[];
  readonly messageIds: string[];
}

// Run the repository's real eslint.config.ts against synthetic in-memory files
// via a single Node child process so tools/ stays free of an eslint dependency
// while still exercising WEB_FILES scoping and per-file exemptions.
const lintWithRepoConfig = (cases: readonly LintCase[]): LintCaseResult[] => {
  const runner = `
    import { ESLint } from 'eslint';
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const cases = JSON.parse(raw);
    const eslint = new ESLint({ cwd: process.cwd() });
    const out = [];
    for (const item of cases) {
      const [result] = await eslint.lintText(item.code, { filePath: item.filePath });
      const fatalMessages = result.messages
        .filter(m => m.fatal)
        .map(m => m.message);
      const ids = result.messages
        .filter(m => m.ruleId === 'floway/monospace-sizing')
        .map(m => m.messageId);
      out.push({ fatalMessages, messageIds: ids });
    }
    process.stdout.write(JSON.stringify(out));
  `;

  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', runner], {
    cwd: repoRoot,
    input: JSON.stringify(cases),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });

  return JSON.parse(stdout) as LintCaseResult[];
};

// Use an existing project file path so @typescript-eslint/parser's
// projectService parses the in-memory code against web/app/tsconfig.json
// without raising a file-not-in-project fatal error.
const appFile = 'web/app/src/root.tsx';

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

    const results = lintWithRepoConfig([...blockedCases, ...validCases]);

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
