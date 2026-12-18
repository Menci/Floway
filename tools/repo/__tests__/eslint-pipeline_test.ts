import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { pipelineEslintPlugin } from '../src/eslint-pipeline.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const oxlintBin = resolve(repoRoot, 'node_modules/.bin/oxlint');

interface LintCase {
  readonly filePath: string;
  readonly code: string;
}

interface LintHit {
  readonly ruleId: string;
  readonly messageId: string;
  readonly message: string;
}

interface LintCaseResult {
  readonly fatalMessages: string[];
  readonly hits: LintHit[];
}

interface OxlintDiagnostic {
  readonly code?: string;
  readonly message: string;
  readonly filename?: string;
  readonly severity?: string;
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchMessageId = (ruleName: string, message: string): string => {
  const rule = (pipelineEslintPlugin.rules as Record<string, { meta: { messages: Record<string, string> } }>)[ruleName];
  if (!rule) return '';
  for (const [messageId, template] of Object.entries(rule.meta.messages)) {
    const pattern = `^${escapeRegex(template).replace(/\\\{\\\{[^}]+\\\}\\\}/g, '[\\s\\S]+')}$`;
    if (new RegExp(pattern).test(message)) return messageId;
  }
  return '';
};

const extractRuleId = (code: string | undefined): string => {
  if (!code) return '';
  const match = /^([^(]+)\(([^)]+)\)$/.exec(code);
  return match ? `${match[1]}/${match[2]}` : code;
};

// Materialize each fixture case under a temporary root and run the real `oxlint`
// binary against the `pipeline/*` overrides extracted from the repository's
// `oxlint.config.ts`. Cases that share an exact `filePath` are split across
// minimal batches so every case runs against its exact path while keeping the
// full suite to a handful of native invocations.
const lintPipelineWithRepoConfig = (cases: readonly LintCase[]): LintCaseResult[] => {
  const results: LintCaseResult[] = Array.from({ length: cases.length }, () => ({
    fatalMessages: [],
    hits: [],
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
  const pipelinePluginPath = resolve(repoRoot, 'tools/repo/src/eslint-pipeline.ts');

  for (const batch of batches) {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'floway-oxlint-pipeline-')));
    try {
      const configPath = join(tempRoot, 'oxlint.config.mjs');
      writeFileSync(configPath, `
import repoConfig from ${JSON.stringify(repoConfigUrl)};

const pipelineOverrides = (repoConfig.overrides ?? [])
  .filter(override => Object.keys(override.rules ?? {}).some(name => name.startsWith('pipeline/')))
  .map(override => ({
    files: override.files,
    ...(override.excludeFiles ? { excludeFiles: override.excludeFiles } : {}),
    jsPlugins: [{ name: 'pipeline', specifier: ${JSON.stringify(pipelinePluginPath)} }],
    rules: Object.fromEntries(
      Object.entries(override.rules ?? {}).filter(([name]) => name.startsWith('pipeline/')),
    ),
  }));

export default {
  options: { typeAware: false },
  categories: { correctness: 'off' },
  plugins: [],
  overrides: pipelineOverrides,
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
        const ruleId = extractRuleId(diag.code);
        if (!ruleId.startsWith('pipeline/')) {
          results[entry.index]!.fatalMessages.push(diag.message);
          continue;
        }
        const ruleName = ruleId.slice('pipeline/'.length);
        results[entry.index]!.hits.push({
          ruleId,
          messageId: matchMessageId(ruleName, diag.message),
          message: diag.message,
        });
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return results;
};

const stageFixture = 'gateway/data-plane/src/pipelines/chat/openai-responses/stages/__pipeline-lint-fixture__.ts';
const commonFixture = 'gateway/data-plane/src/pipelines/common/stages/__pipeline-lint-fixture__.ts';
const upstreamHttpFixture = 'upstreams/core/runtime/src/http/__pipeline-lint-fixture__.ts';
const shapeRequestFixture = 'gateway/data-plane/src/pipelines/chat/openai-responses/stages/shape-request.ts';

describe('pipeline/* ESLint architecture guardrails', () => {
  it('enforces all seven pipeline rules and repository file scoping without false positives', () => {
    const blockedCases: Array<LintCase & {
      readonly ruleId: string;
      readonly messageId: string;
      readonly messageContains?: string;
    }> = [
      // 1. pipeline/define-space-allowlist
      {
        filePath: stageFixture,
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          const rogueSpace = defineSpace<{ foo: string }>();
          export { rogueSpace };
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'notAllowlisted',
        messageContains: 'tools/repo/src/eslint-pipeline.ts',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineSpace as makeSpace } from '@floway-dev/pipeline';
          export const rogueSpace = makeSpace<{ foo: string }>();
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'notAllowlisted',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/decision/index.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          export const leakedSpace = defineSpace<{ foo: string }>();
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'exportForbidden',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/rerank/index.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          const leakedSpace = defineSpace<{ foo: string }>();
          export { leakedSpace };
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'exportForbidden',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/chat/openai-chat-completions/index.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          const leakedSpace = defineSpace<{ foo: string }>();
          export default leakedSpace;
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'exportForbidden',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          export const makeDynamicSpace = <T>() => defineSpace<{ item: T }>();
        `,
        ruleId: 'pipeline/define-space-allowlist',
        messageId: 'insideFunction',
      },

      // 2. pipeline/compile-allowlist
      {
        filePath: stageFixture,
        code: `
          import { compile } from '@floway-dev/pipeline';
          export const run = (p: any) => compile(p);
        `,
        ruleId: 'pipeline/compile-allowlist',
        messageId: 'compileNotAllowlisted',
        messageContains: 'compiled.ts',
      },
      {
        filePath: 'gateway/plugins/runtime/src/manager.ts',
        code: `
          import { compile } from '@floway-dev/pipeline';
          export const run = (p: any) => compile(p);
        `,
        ruleId: 'pipeline/compile-allowlist',
        messageId: 'compileNotAllowlisted',
        messageContains: 'gateway/plugins/runtime/src/upstream-driver.ts',
      },
      {
        filePath: stageFixture,
        code: `
          import { compose } from '@floway-dev/pipeline';
          export const p = compose({ spaces: [], request: {}, response: {}, stages: [] });
        `,
        ruleId: 'pipeline/compile-allowlist',
        messageId: 'missingComposeName',
      },
      {
        filePath: stageFixture,
        code: `
          import { compose } from '@floway-dev/pipeline';
          export const p = compose({ name: '   ', spaces: [], request: {}, response: {}, stages: [] });
        `,
        ruleId: 'pipeline/compile-allowlist',
        messageId: 'missingComposeName',
      },
      {
        filePath: stageFixture,
        code: `
          import { compose } from '@floway-dev/pipeline';
          export const build = (label: string) => compose({ name: \`\${label}\`, spaces: [], request: {}, response: {}, stages: [] });
        `,
        ruleId: 'pipeline/compile-allowlist',
        messageId: 'missingComposeName',
      },

      // 3. pipeline/pure-space-values
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          export const s = defineSpace<{ expand: () => void }, Record<never, never>>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'functionValue',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          export const s = defineSpace<Record<never, never>, { deferred: Promise<string> }>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'promiseValue',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          interface BaseReq {
            expand: () => Promise<void>;
          }
          interface GatewayReq extends BaseReq {
            self?: GatewayReq;
          }
          export const s = defineSpace<GatewayReq, Record<never, never>>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'functionValue',
      },
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          type ResShape = { readonly handle: PromiseLike<number> };
          export const s = defineSpace<Record<never, never>, ResShape>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'promiseValue',
      },
      {
        filePath: stageFixture,
        code: `
          import { required } from '@floway-dev/pipeline';
          export const slot = required<() => void>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'functionValue',
      },
      {
        filePath: stageFixture,
        code: `
          import { optional } from '@floway-dev/pipeline';
          export const slot = optional<Promise<string>>();
        `,
        ruleId: 'pipeline/pure-space-values',
        messageId: 'promiseValue',
      },

      // 4. pipeline/dial-started-at-allowlist
      {
        filePath: stageFixture,
        code: `
          export const hadDial = (res: Record<string, unknown>) => 'outbound.http.dialStartedAt' in res;
        `,
        ruleId: 'pipeline/dial-started-at-allowlist',
        messageId: 'dialStartedAtNotAllowlisted',
        messageContains: 'tools/repo/src/eslint-pipeline.ts',
      },
      {
        filePath: stageFixture,
        code: `
          export const key = \`outbound.http.dialStartedAt\`;
        `,
        ruleId: 'pipeline/dial-started-at-allowlist',
        messageId: 'dialStartedAtNotAllowlisted',
      },

      // 5. pipeline/no-common-protocol-hardcoding
      {
        filePath: commonFixture,
        code: `
          export const isResponses = (op: string) => op === 'openaiResponses';
        `,
        ruleId: 'pipeline/no-common-protocol-hardcoding',
        messageId: 'protocolHardcoding',
      },
      {
        filePath: commonFixture,
        code: `
          export const handle = (op: string) => {
            switch (op) {
            case 'anthropicMessages':
              return true;
            default:
              return false;
            }
          };
        `,
        ruleId: 'pipeline/no-common-protocol-hardcoding',
        messageId: 'protocolHardcoding',
      },
      {
        filePath: commonFixture,
        code: `
          export const isChat = (op: string) => ['openaiChatCompletions', 'geminiGenerateContent'].includes(op);
        `,
        ruleId: 'pipeline/no-common-protocol-hardcoding',
        messageId: 'protocolHardcoding',
      },
      {
        filePath: commonFixture,
        code: `
          export const hasOp = (ops: Set<string>) => ops.has('openaiEmbeddings');
        `,
        ruleId: 'pipeline/no-common-protocol-hardcoding',
        messageId: 'protocolHardcoding',
      },
      {
        filePath: upstreamHttpFixture,
        code: `
          const special = new Set(['openai-responses']);
          export const isSpecial = (slug: string) => special.has(slug);
        `,
        ruleId: 'pipeline/no-common-protocol-hardcoding',
        messageId: 'protocolHardcoding',
      },

      // 6. pipeline/no-is-abort-error
      {
        filePath: stageFixture,
        code: `
          export const isAbortError = (err: unknown) => err instanceof Error && err.name === 'AbortError';
        `,
        ruleId: 'pipeline/no-is-abort-error',
        messageId: 'declareIsAbortError',
      },
      {
        filePath: stageFixture,
        code: `
          export function isAbortError(err: unknown): boolean {
            return err instanceof DOMException;
          }
        `,
        ruleId: 'pipeline/no-is-abort-error',
        messageId: 'declareIsAbortError',
      },
      {
        filePath: stageFixture,
        code: `
          export const check = (err: unknown) => isAbortError(err);
        `,
        ruleId: 'pipeline/no-is-abort-error',
        messageId: 'useIsAbortError',
      },
      {
        filePath: stageFixture,
        code: `
          import { isAbortError } from './abort.ts';
          export const check = (err: unknown) => isAbortError(err);
        `,
        ruleId: 'pipeline/no-is-abort-error',
        messageId: 'useIsAbortError',
      },

      // 7. pipeline/stage-discipline
      {
        filePath: stageFixture,
        code: `
          import { defineStep } from '@floway-dev/pipeline';
          export const createFooStage = () => defineStep({
            name: 'test:foo',
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'zeroParamStageFactory',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineTerminal } from '@floway-dev/pipeline';
          export function createBarStage() {
            return defineTerminal({
              name: 'test:bar',
              execute: async () => ({}),
            });
          }
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'zeroParamStageFactory',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineBranch } from '@floway-dev/pipeline';
          export const singleBranch = defineBranch({
            name: 'test:single',
            to: { onlyOne: {} },
            execute: async (req, scope) => await scope.to.onlyOne(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'singleTargetBranch',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineBranch, required } from '@floway-dev/pipeline';
          export const sameTypeSingleBranch = defineBranch({
            name: 'test:same-type-single',
            to: {
              target: {
                response: {
                  needs: { response: required<string>() },
                  provides: { response: required<string>() },
                },
              },
            },
            execute: async (req, scope) => await scope.to.target(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'singleTargetBranch',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineStep, optional, required } from '@floway-dev/pipeline';
          export const createVariant = (strict: boolean) => defineStep({
            name: 'test:variant',
            request: {
              needs: {
                payload: strict ? required<string>() : optional<string>(),
              },
            },
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'ternaryInPortSpec',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineStep, required } from '@floway-dev/pipeline';
          export const createVariant = (extra: boolean) => defineStep({
            name: 'test:variant-spread',
            request: {
              provides: {
                ...(extra ? { extra: required<string>() } : {}),
              },
            },
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'ternaryInPortSpec',
      },
      {
        filePath: stageFixture,
        code: `
          import { defineStep } from '@floway-dev/pipeline';
          export const createVariant = (dropA: boolean) => defineStep({
            name: 'test:variant-consumes',
            request: {
              consumes: [dropA ? 'a' : 'b'],
            },
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'ternaryInPortSpec',
      },
      {
        filePath: shapeRequestFixture,
        code: `
          import { defineStep, service } from '@floway-dev/pipeline';
          export const shapeStage = defineStep({
            name: 'gateway:openai-responses:shape-request',
            services: service<{ readonly log: () => void }>(),
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'shapeRequestForbiddenProperty',
      },
      {
        filePath: shapeRequestFixture,
        code: `
          import { defineStep, required } from '@floway-dev/pipeline';
          export const shapeStage = defineStep({
            name: 'gateway:openai-responses:shape-request',
            shortCircuit: { response: required<string>() },
            execute: async (req, scope) => await scope.next(req),
          });
        `,
        ruleId: 'pipeline/stage-discipline',
        messageId: 'shapeRequestForbiddenProperty',
      },
    ];

    const validCases: LintCase[] = [
      // Allowlisted domain space with Services carrying functions/Promises (3rd type arg)
      {
        filePath: 'gateway/data-plane/src/pipelines/common/space.ts',
        code: `
          import { defineSpace, type Resource, type Stream } from '@floway-dev/pipeline';
          interface Services {
            readonly load: () => Promise<void>;
          }
          interface Req {
            readonly body: Stream<string>;
            readonly handle: Resource<number>;
          }
          export const gatewaySpace = defineSpace<Req, { readonly ok: boolean }, Services>();
        `,
      },
      // Allowlisted route-local unexported Space
      {
        filePath: 'gateway/data-plane/src/pipelines/decision/index.ts',
        code: `
          import { defineSpace } from '@floway-dev/pipeline';
          const decisionRenderedSpace = defineSpace<{ payload: string }, { response: number }>();
          export const ref = () => decisionRenderedSpace;
        `,
      },
      // Allowlisted compiled.ts + named compose
      {
        filePath: 'gateway/data-plane/src/pipelines/compiled.ts',
        code: `
          import { compile, compose } from '@floway-dev/pipeline';
          export const compiled = compile(compose({
            name: 'gateway:test',
            spaces: [],
            request: {},
            response: {},
            stages: [],
          }));
        `,
      },
      // Allowlisted plugin preflight compilation in upstream-driver.ts
      {
        filePath: 'gateway/plugins/runtime/src/upstream-driver.ts',
        code: `
          import { compile, compose } from '@floway-dev/pipeline';
          export const compiled = compile(compose({
            name: 'plugin:preflight',
            spaces: [],
            request: {},
            response: {},
            stages: [],
          }));
        `,
      },
      // Template literal compose name with static text
      {
        filePath: stageFixture,
        code: `
          import { compose } from '@floway-dev/pipeline';
          export const make = (proto: string) => compose({
            name: \`gateway:decision:\${proto}\`,
            spaces: [],
            request: {},
            response: {},
            stages: [],
          });
        `,
      },
      // Allowlisted dialStartedAt file
      {
        filePath: 'gateway/data-plane/src/pipelines/common/stages/record-metering.ts',
        code: `
          import { optional } from '@floway-dev/pipeline';
          export const spec = { 'outbound.http.dialStartedAt': optional<number>() };
        `,
      },
      // Non-protocol comparison inside common/
      {
        filePath: commonFixture,
        code: `
          export const isReady = (status: string, op: string, target: string) => status === 'ready' && op === target;
        `,
      },
      // Protocol op comparison outside common/ and upstreams/core/runtime/src/http/
      {
        filePath: stageFixture,
        code: `
          export const isResponses = (op: string) => op === 'openaiResponses';
        `,
      },
      // Browser web file using isAbortError (excluded from server-side rule)
      {
        filePath: 'web/app/src/__pipeline-lint-fixture__.tsx',
        code: `
          import { isAbortError } from '@floway-dev/web-lib';
          export const check = (err: unknown) => isAbortError(err);
        `,
      },
      // Test files excluded from all pipeline rules
      {
        filePath: 'gateway/data-plane/__tests__/__pipeline-lint-fixture___test.ts',
        code: `
          import { compile, defineSpace } from '@floway-dev/pipeline';
          export const s = defineSpace<{ fn: () => Promise<void> }>();
          export const c = (p: any) => compile(p);
          export const k = 'outbound.http.dialStartedAt';
          export const isAbortError = () => false;
        `,
      },
      // Valid stage patterns: plain constant, parameterized factory with spread passthrough,
      // 2-target branch, dynamic branch, cross-Space single-target branch, stateless shape-request
      {
        filePath: stageFixture,
        code: `
          import { defineBranch, defineStep, dynamic, required, service } from '@floway-dev/pipeline';

          export const plainStage = defineStep({
            name: 'test:plain',
            services: service<{ readonly run: () => Promise<void> }>(),
            shortCircuit: { response: required<string>() },
            execute: async (req, scope) => (scope.signal.aborted ? { response: 'aborted' } : await scope.next(req)),
          });

          export const createParameterizedStage = (options: { readonly needs: Record<string, never> }) =>
            defineStep({
              name: 'test:param',
              request: {
                needs: { ...options.needs, id: required<string>() },
              },
              execute: async (req, scope) => await scope.next(req),
            });

          export const createOptionalParamStage = (options?: { readonly name?: string }) =>
            defineStep({
              name: options?.name ?? 'test:optional-param',
              execute: async (req, scope) => await scope.next(req),
            });

          export const twoTargetBranch = defineBranch({
            name: 'test:two-target',
            to: { a: {}, b: {} },
            execute: async (req, scope) => await scope.to.a(req),
          });

          export const dynamicBranch = defineBranch({
            name: 'test:dynamic',
            to: dynamic({ response: { needs: { response: required<string>() } } }),
            execute: async (req, scope) => await scope.to.default!(req),
          });

          export const crossSpaceSingleBranch = defineBranch({
            name: 'test:cross-space-single',
            to: {
              target: {
                response: {
                  needs: { response: required<CanonicalResult>() },
                  provides: { response: required<RenderedResult>() },
                },
              },
            },
            execute: async (req, scope) => await scope.to.target(req),
          });
        `,
      },
      {
        filePath: shapeRequestFixture,
        code: `
          import { defineStep, required } from '@floway-dev/pipeline';
          export const shapeStage = defineStep({
            name: 'gateway:openai-responses:shape-request',
            request: {
              needs: { payload: required<string>() },
              provides: { payload: required<string>() },
            },
            execute: async (req, scope) => await scope.next(req),
          });
        `,
      },
    ];

    const results = lintPipelineWithRepoConfig([...blockedCases, ...validCases]);

    for (let i = 0; i < blockedCases.length; i += 1) {
      const expected = blockedCases[i]!;
      const result = results[i]!;
      expect(result.fatalMessages, `blocked case #${i} parse errors`).toEqual([]);
      const matching = result.hits.filter(
        h => h.ruleId === expected.ruleId && h.messageId === expected.messageId,
      );
      expect(
        matching.length,
        `blocked case #${i} expected ${expected.ruleId} (${expected.messageId}), got ${JSON.stringify(result.hits)}`,
      ).toBeGreaterThan(0);
      if (expected.messageContains !== undefined) {
        expect(matching[0]!.message, `blocked case #${i} message text`).toContain(expected.messageContains);
      }
    }

    for (let i = 0; i < validCases.length; i += 1) {
      const valid = validCases[i]!;
      const result = results[blockedCases.length + i]!;
      expect(result.fatalMessages, `valid case #${i} parse errors`).toEqual([]);
      expect(result.hits, `valid case #${i} (${valid.filePath})`).toEqual([]);
    }
  }, 30_000);
});
