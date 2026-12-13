import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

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

// Resolve each path's merged ESLint flat config from the repository's
// `eslint.config.ts` via `ESLint.calculateConfigForFile`, then run only
// `pipeline/*` rules in pure-AST `Linter` mode. Running without TS project
// loading keeps in-memory fixtures deterministic while still exercising real
// file-scoping and ignore rules from `eslint.config.ts`.
const lintPipelineWithRepoConfig = (cases: readonly LintCase[]): LintCaseResult[] => {
  const runner = `
    import { ESLint, Linter } from 'eslint';
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const cases = JSON.parse(raw);
    const eslint = new ESLint({ cwd: process.cwd() });
    const linter = new Linter();
    const out = [];
    for (const item of cases) {
      const resolved = await eslint.calculateConfigForFile(item.filePath);
      const pipelinePlugin = resolved?.plugins?.pipeline;
      const pipelineRules = Object.fromEntries(
        Object.entries(resolved?.rules ?? {}).filter(([name]) => name.startsWith('pipeline/')),
      );
      if (!pipelinePlugin || Object.keys(pipelineRules).length === 0) {
        out.push({ fatalMessages: [], hits: [] });
        continue;
      }
      const messages = linter.verify(item.code, [{
        files: ['**/*.{ts,tsx}'],
        languageOptions: {
          parser: resolved.languageOptions.parser,
          ecmaVersion: resolved.languageOptions.ecmaVersion,
          sourceType: resolved.languageOptions.sourceType,
          parserOptions: {
            ecmaFeatures: resolved.languageOptions.parserOptions?.ecmaFeatures,
          },
        },
        plugins: { pipeline: pipelinePlugin },
        rules: pipelineRules,
      }], item.filePath);
      out.push({
        fatalMessages: messages.filter(m => m.fatal).map(m => m.message),
        hits: messages
          .filter(m => m.ruleId?.startsWith('pipeline/'))
          .map(m => ({ ruleId: m.ruleId, messageId: m.messageId, message: m.message })),
      });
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
        messageContains: 'tools/src/eslint-pipeline.ts',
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
        messageContains: 'tools/src/eslint-pipeline.ts',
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
