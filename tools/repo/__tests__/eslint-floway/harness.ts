import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const oxlintBin = resolve(repoRoot, 'node_modules/.bin/oxlint');
const flowayPluginPath = resolve(repoRoot, 'tools/repo/src/eslint-floway/index.ts');

export interface LintCase {
  readonly filePath: string;
  readonly code: string;
}

export interface LintCaseResult {
  readonly fatalMessages: string[];
  readonly messageIds: string[];
}

interface OxlintDiagnostic {
  readonly code?: string;
  readonly message: string;
  readonly filename?: string;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchMessageId = (messages: Readonly<Record<string, string>>, message: string): string => {
  for (const [messageId, template] of Object.entries(messages)) {
    const pattern = `^${escapeRegex(template).replace(/\\\{\\\{[^}]+\\\}\\\}/g, '[\\s\\S]+')}$`;
    if (new RegExp(pattern).test(message)) return messageId;
  }
  return '';
};

// Materialize each fixture case under a temporary root and run the real `oxlint`
// binary against the `floway/<ruleId>` overrides extracted from `oxlint.config.ts`,
// exercising real `WEB_FILES` scoping, `excludeFiles`, and per-file exemptions.
export const lintFlowayRuleWithRepoConfig = (
  ruleId: string,
  messages: Readonly<Record<string, string>>,
  cases: readonly LintCase[],
): LintCaseResult[] => {
  const fullRuleName = `floway/${ruleId}`;
  const expectedDiagnosticCode = `floway(${ruleId})`;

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

  for (const batch of batches) {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), `floway-oxlint-${ruleId}-`)));
    try {
      const configPath = join(tempRoot, 'oxlint.config.mjs');
      writeFileSync(configPath, `
import repoConfig from ${JSON.stringify(repoConfigUrl)};

const ruleOverrides = (repoConfig.overrides ?? [])
  .filter(override => Object.hasOwn(override.rules ?? {}, ${JSON.stringify(fullRuleName)}))
  .map(override => ({
    files: override.files,
    ...(override.excludeFiles ? { excludeFiles: override.excludeFiles } : {}),
    ...(override.jsPlugins ? { jsPlugins: [{ name: 'floway', specifier: ${JSON.stringify(flowayPluginPath)} }] } : {}),
    rules: { ${JSON.stringify(fullRuleName)}: override.rules[${JSON.stringify(fullRuleName)}] },
  }));

export default {
  options: { typeAware: false },
  categories: { correctness: 'off' },
  plugins: [],
  overrides: ruleOverrides,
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
        if (diag.code !== expectedDiagnosticCode) {
          results[entry.index]!.fatalMessages.push(diag.message);
          continue;
        }
        results[entry.index]!.messageIds.push(matchMessageId(messages, diag.message));
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return results;
};
