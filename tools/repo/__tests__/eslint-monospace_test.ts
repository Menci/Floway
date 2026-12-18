import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { monospaceEslintPlugin } from '../src/eslint-monospace.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const oxlintBin = resolve(repoRoot, 'node_modules/.bin/oxlint');

interface LintCase {
  readonly filePath: string;
  readonly code: string;
}

interface LintCaseResult {
  readonly fatalMessages: string[];
  readonly messageIds: string[];
}

interface OxlintDiagnostic {
  readonly code?: string;
  readonly message: string;
  readonly filename?: string;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchMessageId = (message: string): string => {
  const messages = monospaceEslintPlugin.rules['monospace-sizing'].meta.messages;
  for (const [messageId, template] of Object.entries(messages)) {
    const pattern = `^${escapeRegex(template).replace(/\\\{\\\{[^}]+\\\}\\\}/g, '[\\s\\S]+')}$`;
    if (new RegExp(pattern).test(message)) return messageId;
  }
  return '';
};

// Materialize each fixture case under a temporary root and run the real `oxlint`
// binary against the `floway/monospace-sizing` overrides extracted from
// `oxlint.config.ts`, exercising real `WEB_FILES` scoping and exemptions.
const lintWithRepoConfig = (cases: readonly LintCase[]): LintCaseResult[] => {
  const results: LintCaseResult[] = Array.from({ length: cases.length }, () => ({
    fatalMessages: [],
    messageIds: [],
  }));

  const batches: Array<Map<string, { index: number; code: string }>> = [];
  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index]!;
    let targetBatch = batches.find(batch => !batch.has(item.filePath));
    if (!targetBatch) {
      targetBatch = new Map();
      batches.push(targetBatch);
    }
    targetBatch.set(item.filePath, { index, code: item.code });
  }

  const repoConfigUrl = pathToFileURL(resolve(repoRoot, 'oxlint.config.ts')).href;
  const monospacePluginPath = resolve(repoRoot, 'tools/repo/src/eslint-monospace.ts');

  for (const batch of batches) {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'floway-oxlint-mono-')));
    try {
      const configPath = join(tempRoot, 'oxlint.config.mjs');
      writeFileSync(configPath, `
import repoConfig from ${JSON.stringify(repoConfigUrl)};

const monospaceOverrides = (repoConfig.overrides ?? [])
  .filter(override => Object.hasOwn(override.rules ?? {}, 'floway/monospace-sizing'))
  .map(override => ({
    files: override.files,
    ...(override.excludeFiles ? { excludeFiles: override.excludeFiles } : {}),
    ...(override.jsPlugins ? { jsPlugins: [{ name: 'floway', specifier: ${JSON.stringify(monospacePluginPath)} }] } : {}),
    rules: { 'floway/monospace-sizing': override.rules['floway/monospace-sizing'] },
  }));

export default {
  options: { typeAware: false },
  categories: { correctness: 'off' },
  plugins: [],
  overrides: monospaceOverrides,
};
`, 'utf8');

      const relFiles: string[] = [];
      for (const [filePath, { code }] of batch) {
        const absFile = join(tempRoot, filePath);
        mkdirSync(dirname(absFile), { recursive: true });
        writeFileSync(absFile, code, 'utf8');
        relFiles.push(filePath);
      }

      const proc = spawnSync(oxlintBin, ['--config', configPath, '--format', 'json', ...relFiles], {
        cwd: tempRoot,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      });

      if (proc.error) throw proc.error;
      const parsed = JSON.parse(proc.stdout) as { diagnostics?: OxlintDiagnostic[] };
      for (const diag of parsed.diagnostics ?? []) {
        const normalizedFile = diag.filename?.replaceAll('\\', '/').replace(/^\.\//, '') ?? '';
        const entry = batch.get(normalizedFile);
        if (!entry) continue;
        if (diag.code !== 'floway(monospace-sizing)') {
          results[entry.index]!.fatalMessages.push(diag.message);
          continue;
        }
        results[entry.index]!.messageIds.push(matchMessageId(diag.message));
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return results;
};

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
