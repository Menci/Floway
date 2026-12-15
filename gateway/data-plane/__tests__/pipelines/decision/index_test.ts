import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../src/hosts/http.ts';
import { getCompiledDataPlane } from '../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { modelPricing, type ModelPricing, tokenPricingEntry } from '@floway-dev/pricing';
import {
  encodeJsonBody,
  parseJSONWithRawNumbers,
} from '@floway-dev/protocols/common';
import type {
  DecisionProtocol,
} from '@floway-dev/protocols/decision';
import { parseDecisionResponse, serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  operationOk,
  requireDecisionTarget,
  transportError,
  UpstreamContractError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import type { DecisionTarget } from '@floway-dev/upstream-shared';

const DECISION_ROUTE_KEYS = {
  'typesafe-systemone': 'typesafeSystemOne',
  'openai-decisions': 'openAiDecisions',
  'gemini-decisions': 'geminiDecisions',
} as const;

const makeDecisionUpstream = (id = 'up_decision', sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Decision ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {},
  state: null,
});

const seedDecisionModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  target: DecisionTarget,
  options: { upstreamId?: string; sortOrder?: number; pricing?: ModelPricing } = {},
): Promise<void> => {
  const upstreamId = options.upstreamId ?? 'up_decision';
  await saveUpstreamForTest(env.repo.upstreams, makeDecisionUpstream(upstreamId, options.sortOrder ?? 0));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{
      source: 'manual',
      model: makeTestUpstreamModel({
        id: 'public-decision',
        upstreamModelId: 'raw-decision',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: target,
        ...(options.pricing !== undefined ? { pricing: options.pricing } : {}),
      }),
    }],
  });
};

const mountDecisionApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  sourceProtocol: DecisionProtocol,
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const decision = getCompiledDataPlane().httpRoutes[DECISION_ROUTE_KEYS[sourceProtocol]];
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    c.set('clientSettings', env.services.auth.clientSettings);
    await next();
  });
  app.post('/decision', c => servePipelineHttp(c, decision));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/decision', () => {
  it('preserves raw numeric tokens on request and cross-dialect response while billing input tokens only', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(
      env,
      { protocol: 'typesafe-systemone' },
      { pricing: { entries: [{ rates: { input_tokens: '0.000042' } }] } },
    );

    let serializedUpstreamRequest = '';
    // Cross-dialect: OpenAI Decisions client -> System One target.
    const openaiApp = mountDecisionApp(env, 'openai-decisions', bg);
    const res = await withUpstreamHandlers({
      custom: {
        decision: async ({ model, payload }) => {
          const target = requireDecisionTarget(model);
          serializedUpstreamRequest = new TextDecoder().decode(
            encodeJsonBody(serializeDecisionRequest(target.protocol, 'raw-decision', payload)),
          );
          // Trailing zeroes on probability (`0.500000`) would be stripped by standard JSON.parse.
          const rawResponse = parseJSONWithRawNumbers(
            '{"model":"s1","answers":{"is_bug":{"type":"noul","noul":0.500000}},"usage":{"input_tokens":56,"output_tokens":1}}',
          ) as Record<string, unknown>;
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, rawResponse),
            ),
          };
        },
      },
    }, () => openaiApp.request('http://localhost/decision', {
      method: 'POST',
      body: '{"model":"public-decision","input":[{"role":"user","content":[{"type":"input_json","data":{"amount":1.00}}]}],"questions":[{"type":"predicate","name":"is_bug","instructions":"Is this a bug?"}]}',
    }));

    expect(res.status).toBe(200);
    const rawResponseText = await res.text();
    // Both request raw token (`1.00`) and cross-dialect response raw token (`0.500000`) survive verbatim!
    expect(serializedUpstreamRequest).toContain('"amount":1.00');
    expect(rawResponseText).toContain('"probability":0.500000');

    await Promise.all(bg);
    const [usage] = await env.repo.usage.listAll();
    expect(usage!.requests).toBe(1);
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '56', unitPrice: '0.000042' }]);
    const [perf] = await env.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'decision', requests: 1, errorsNoOutput: 0 });
  });

  it('splits cached input tokens, selects long-context pricing on total prompt tokens, and records dump totals', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(
      env,
      { protocol: 'openai-decisions' },
      {
        pricing: modelPricing(
          tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125' }),
          tokenPricingEntry(
            { input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25' },
            { inputTokens: { operator: 'gt', value: 272000 } },
          ),
        ),
      },
    );

    const usages = [
      { input_tokens: 272000, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
      { input_tokens: 272001, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
    ];
    let index = 0;
    const app = mountDecisionApp(env, 'openai-decisions', bg);

    await withUpstreamHandlers({
      custom: {
        decision: async ({ model }) => {
          const target = requireDecisionTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 'gpt-6-luna',
                answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
                usage: usages[index++]!,
              }),
            ),
          };
        },
      },
    }, async () => {
      for (const _usage of usages) {
        const res = await app.request('http://localhost/decision', {
          method: 'POST',
          body: JSON.stringify({
            model: 'public-decision',
            input: 'The API returns 500.',
            questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
          }),
        });
        expect(res.status).toBe(200);
      }
    });

    await Promise.all(bg);
    const records = await env.repo.usage.listAll();
    expect(records).toHaveLength(2);
    const base = records.find(record => Object.keys(record.pricingSelector).length === 0)!;
    const longContext = records.find(record => Object.keys(record.pricingSelector).length > 0)!;
    expect(base.metrics).toEqual([
      { metric: 'input_tokens', quantity: '22000', unitPrice: '0.0000001' },
      { metric: 'input_cache_read_tokens', quantity: '200000', unitPrice: '0.00000001' },
      { metric: 'input_cache_write_tokens', quantity: '50000', unitPrice: '0.000000125' },
    ]);
    expect(longContext.pricingSelector).toEqual({ inputTokens: { operator: 'gt', value: 272000 } });
    expect(longContext.metrics).toEqual([
      { metric: 'input_tokens', quantity: '22001', unitPrice: '0.0000002' },
      { metric: 'input_cache_read_tokens', quantity: '200000', unitPrice: '0.00000002' },
      { metric: 'input_cache_write_tokens', quantity: '50000', unitPrice: '0.00000025' },
    ]);
    expect(env.dumpStubs.stored.map(entry => ({
      inputTokens: entry.record.meta.inputTokens,
      outputTokens: entry.record.meta.outputTokens,
    }))).toEqual([
      { inputTokens: 272000, outputTokens: null },
      { inputTokens: 272001, outputTokens: null },
    ]);
  });

  it('halts failover on malformed 2xx decode UpstreamContractError, records 0 usage + errorsNoOutput, and preserves filtered upstream headers', async () => {
    const envOpenAI = createTestPipelineEnv();
    const bgOpenAI: Promise<unknown>[] = [];
    await seedDecisionModel(envOpenAI, { protocol: 'openai-decisions' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedDecisionModel(envOpenAI, { protocol: 'openai-decisions' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedOpenAI: string[] = [];
    const openaiApp = mountDecisionApp(envOpenAI, 'openai-decisions', bgOpenAI);
    const openaiRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream, model }) => {
          triedOpenAI.push(upstream.id);
          if (upstream.id === 'up_bad') {
            const head = {
              status: 200,
              headers: [
                ['content-type', 'text/plain'],
                ['x-decision-trace', 'bad-usage'],
                ['set-cookie', 'secret=drop'],
              ] as const,
            };
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: transportError(
                new UpstreamContractError('Cached tokens (110) exceed input_tokens (100)', {
                  status: 200,
                  contentType: 'text/plain',
                  bodySnippet: 'bad',
                  headers: head.headers,
                }),
                head,
              ),
            };
          }
          const target = requireDecisionTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 'gpt-6-luna',
                answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
                usage: { input_tokens: 15, output_tokens: 0 },
              }),
            ),
          };
        },
      },
    }, () => openaiApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    }));

    expect(openaiRes.status).toBe(502);
    expect(triedOpenAI).toEqual(['up_bad']);
    expect(openaiRes.headers.get('content-type')).toContain('application/json');
    expect(openaiRes.headers.get('x-decision-trace')).toBe('bad-usage');
    expect(openaiRes.headers.get('set-cookie')).toBeNull();
    const openaiBody = await openaiRes.json() as { error: Record<string, unknown> };
    expect(openaiBody).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'Cached tokens (110) exceed input_tokens (100)',
        provider_specific_fields: {
          name: 'UpstreamContractError',
          stack: expect.any(String),
        },
      },
    });
    expect('name' in openaiBody.error).toBe(false);
    await Promise.all(bgOpenAI);

    expect(await envOpenAI.repo.usage.listAll()).toHaveLength(0);
    const openaiPerfRows = await envOpenAI.repo.performance.listAll();
    expect(openaiPerfRows).toHaveLength(1);
    expect(openaiPerfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'decision',
      requests: 1,
      errorsNoOutput: 1,
    });
    expect(envOpenAI.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      error: { kind: 'failed' },
    });

    // Same contract on typesafe-systemone returns the flat internal_error envelope and halts failover.
    const envS1 = createTestPipelineEnv();
    const bgS1: Promise<unknown>[] = [];
    await seedDecisionModel(envS1, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedDecisionModel(envS1, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedS1: string[] = [];
    const s1App = mountDecisionApp(envS1, 'typesafe-systemone', bgS1);
    const s1Res = await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream }) => {
          triedS1.push(upstream.id);
          const head = {
            status: 200,
            headers: [
              ['content-type', 'text/plain'],
              ['x-decision-trace', 's1-bad-2xx'],
              ['set-cookie', 'secret=drop'],
            ] as const,
          };
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: transportError(
              new UpstreamContractError('Decision response body must be valid JSON', {
                status: 200,
                contentType: 'text/plain',
                bodySnippet: 'bad',
                headers: head.headers,
              }),
              head,
            ),
          };
        },
      },
    }, () => s1App.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { flag: { type: 'noul', instructions: 'yes?' } },
      }),
    }));

    expect(s1Res.status).toBe(502);
    expect(triedS1).toEqual(['up_bad']);
    expect(s1Res.headers.get('content-type')).toContain('application/json');
    expect(s1Res.headers.get('x-decision-trace')).toBe('s1-bad-2xx');
    expect(s1Res.headers.get('set-cookie')).toBeNull();
    const s1Body = await s1Res.json() as { error: Record<string, unknown> };
    expect(s1Body).toMatchObject({
      error: {
        type: 'internal_error',
        name: 'UpstreamContractError',
        message: 'Decision response body must be valid JSON',
        stack: expect.any(String),
      },
    });
    expect('provider_specific_fields' in s1Body.error).toBe(false);
    await Promise.all(bgS1);

    expect(await envS1.repo.usage.listAll()).toHaveLength(0);
    const s1PerfRows = await envS1.repo.performance.listAll();
    expect(s1PerfRows).toHaveLength(1);
    expect(s1PerfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'decision',
      requests: 1,
      errorsNoOutput: 1,
    });
  });

  it('forwards same-protocol canonical.raw verbatim including vendor extensions and settles request-only without usage', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'typesafe-systemone' });

    const rawBody = {
      model: 's1',
      answers: { flag: { type: 'noul', noul: 0.75 } },
      vendor_ext: 'kept',
    };
    const app = mountDecisionApp(env, 'typesafe-systemone', bg);
    const res = await withUpstreamHandlers({
      custom: {
        decision: async ({ model }) => {
          const target = requireDecisionTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, rawBody),
            ),
          };
        },
      },
    }, () => app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { flag: { type: 'noul', instructions: 'yes?' } },
      }),
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rawBody);
    await Promise.all(bg);

    expect((await env.repo.usage.listAll())[0]!.metrics).toEqual([]);
    expect((await env.repo.performance.listAll())[0]!.errorsNoOutput).toBe(0);
  });

  it('halts failover on post-billing cross-dialect render failures, bills candidate 1 once, preserves filtered upstream headers, and formats panics per protocol', async () => {
    // 1. Cross-dialect render failure on typesafe-systemone (OpenAI refusal cannot render to System One):
    // target metering bills Candidate 1's valid 2xx canonical input_tokens; translate-response throws
    // UpstreamContractError to halt failover (Candidate 2 never called/billed) and return flat internal_error 502.
    const envS1Render = createTestPipelineEnv();
    const bgS1Render: Promise<unknown>[] = [];
    await seedDecisionModel(envS1Render, { protocol: 'openai-decisions' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedDecisionModel(envS1Render, { protocol: 'openai-decisions' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedS1Render: string[] = [];
    const s1RenderApp = mountDecisionApp(envS1Render, 'typesafe-systemone', bgS1Render);
    const s1RenderRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream, model }) => {
          const target = requireDecisionTarget(model);
          triedS1Render.push(upstream.id);
          if (upstream.id === 'up_bad') {
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: operationOk(
                {
                  status: 200,
                  headers: [
                    ['content-type', 'application/json'],
                    ['x-upstream-trace', 's1-refusal'],
                    ['set-cookie', 'secret=drop'],
                  ],
                },
                parseDecisionResponse(target.protocol, {
                  model: 'raw-decision',
                  answers: [{ type: 'refusal', name: 'flag' }],
                  usage: { input_tokens: 33, output_tokens: 1 },
                }),
              ),
            };
          }
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 'raw-decision',
                answers: [{ type: 'predicate', name: 'flag', probability: 0.8 }],
                usage: { input_tokens: 11, output_tokens: 1 },
              }),
            ),
          };
        },
      },
    }, () => s1RenderApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'blocked content',
        questions: { flag: { type: 'noul', instructions: 'check?' } },
      }),
    }));
    expect(s1RenderRes.status).toBe(502);
    expect(triedS1Render).toEqual(['up_bad']);
    expect(s1RenderRes.headers.get('content-type')).toContain('application/json');
    expect(s1RenderRes.headers.get('x-upstream-trace')).toBe('s1-refusal');
    expect(s1RenderRes.headers.get('set-cookie')).toBeNull();
    const s1RenderBody = await s1RenderRes.json() as { error: Record<string, unknown> };
    expect(s1RenderBody).toMatchObject({
      error: {
        type: 'internal_error',
        name: 'UpstreamContractError',
        message: expect.stringContaining('System One cannot express'),
        stack: expect.any(String),
        cause: expect.objectContaining({
          name: 'Error',
          message: expect.stringContaining('System One cannot express'),
        }),
      },
    });
    expect('provider_specific_fields' in s1RenderBody.error).toBe(false);

    await Promise.all(bgS1Render);
    const s1UsageRows = await envS1Render.repo.usage.listAll();
    expect(s1UsageRows).toHaveLength(1);
    expect(s1UsageRows[0]).toMatchObject({
      upstream: 'up_bad',
      requests: 1,
      metrics: [{ metric: 'input_tokens', quantity: '33', unitPrice: null }],
    });
    const s1PerfRows = await envS1Render.repo.performance.listAll();
    expect(s1PerfRows).toHaveLength(1);
    expect(s1PerfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'decision',
      requests: 1,
      errorsNoOutput: 0,
    });
    expect(envS1Render.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-decision',
      error: { kind: 'failed' },
    });

    // 2. Cross-dialect render failure on openai-decisions:
    // target metering bills Candidate 1's valid 2xx canonical input_tokens; translate-response throws
    // UpstreamContractError to halt failover (Candidate 2 never called/billed) and return OpenAI internal_error 502.
    const envOpenAIRender = createTestPipelineEnv();
    const bgOpenAIRender: Promise<unknown>[] = [];
    await seedDecisionModel(envOpenAIRender, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_bad', sortOrder: 1 });
    await seedDecisionModel(envOpenAIRender, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_good', sortOrder: 2 });

    const triedOpenAIRender: string[] = [];
    const openaiRenderApp = mountDecisionApp(envOpenAIRender, 'openai-decisions', bgOpenAIRender);
    const openaiRenderRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream, model }) => {
          triedOpenAIRender.push(upstream.id);
          if (upstream.id === 'up_bad') {
            return {
              'outbound.http.dialStartedAt': performance.now(),
              response: operationOk(
                {
                  status: 200,
                  headers: [
                    ['content-type', 'application/json'],
                    ['x-upstream-trace', 'oai-render'],
                    ['set-cookie', 'secret=drop'],
                  ],
                },
                {
                  raw: { usage: { input_tokens: 19, output_tokens: 1 } },
                  usage: { inputTokens: 19, outputTokens: 1 },
                  get answers(): never {
                    throw new Error('render exploded');
                  },
                },
              ),
            };
          }
          const target = requireDecisionTarget(model);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 's1',
                answers: { is_bug: { type: 'noul', noul: 0.9 } },
                usage: { input_tokens: 10, output_tokens: 1 },
              }),
            ),
          };
        },
      },
    }, () => openaiRenderApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    }));
    expect(openaiRenderRes.status).toBe(502);
    expect(triedOpenAIRender).toEqual(['up_bad']);
    expect(openaiRenderRes.headers.get('content-type')).toContain('application/json');
    expect(openaiRenderRes.headers.get('x-upstream-trace')).toBe('oai-render');
    expect(openaiRenderRes.headers.get('set-cookie')).toBeNull();
    const openaiRenderBody = await openaiRenderRes.json() as { error: Record<string, unknown> };
    expect(openaiRenderBody).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'render exploded',
        provider_specific_fields: {
          name: 'UpstreamContractError',
          stack: expect.any(String),
          cause: expect.objectContaining({
            name: 'Error',
            message: 'render exploded',
          }),
        },
      },
    });
    expect('name' in openaiRenderBody.error).toBe(false);

    await Promise.all(bgOpenAIRender);
    const openaiUsageRows = await envOpenAIRender.repo.usage.listAll();
    expect(openaiUsageRows).toHaveLength(1);
    expect(openaiUsageRows[0]).toMatchObject({
      upstream: 'up_bad',
      requests: 1,
      metrics: [{ metric: 'input_tokens', quantity: '19', unitPrice: null }],
    });
    const openaiPerfRows = await envOpenAIRender.repo.performance.listAll();
    expect(openaiPerfRows).toHaveLength(1);
    expect(openaiPerfRows[0]).toMatchObject({
      upstream: 'up_bad',
      operation: 'decision',
      requests: 1,
      errorsNoOutput: 0,
    });

    // 3. Unhandled stage panics format as OpenAI internal_error on openai-decisions and flat internal_error on typesafe-systemone.
    const envPanic = createTestPipelineEnv();
    const bgPanic: Promise<unknown>[] = [];
    await seedDecisionModel(envPanic, { protocol: 'openai-decisions' });
    const openaiPanicApp = mountDecisionApp(envPanic, 'openai-decisions', bgPanic);
    const s1PanicApp = mountDecisionApp(envPanic, 'typesafe-systemone', bgPanic);

    await withUpstreamHandlers({
      custom: {
        decision: async () => {
          throw new Error('decision boom');
        },
      },
    }, async () => {
      const openaiPanicRes = await openaiPanicApp.request('http://localhost/decision', {
        method: 'POST',
        body: JSON.stringify({
          model: 'public-decision',
          input: 'The API returns 500.',
          questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
        }),
      });
      expect(openaiPanicRes.status).toBe(500);
      const openaiPanicBody = await openaiPanicRes.json() as { error: Record<string, unknown> };
      expect(openaiPanicBody).toMatchObject({
        error: {
          type: 'internal_error',
          message: 'decision boom',
          provider_specific_fields: {
            name: 'Error',
            stack: expect.any(String),
          },
        },
      });
      expect('name' in openaiPanicBody.error).toBe(false);

      const s1PanicRes = await s1PanicApp.request('http://localhost/decision', {
        method: 'POST',
        body: JSON.stringify({
          model: 'public-decision',
          state: 'ok',
          questions: { flag: { type: 'noul', instructions: 'yes?' } },
        }),
      });
      expect(s1PanicRes.status).toBe(500);
      const s1PanicBody = await s1PanicRes.json() as { error: Record<string, unknown> };
      expect(s1PanicBody).toMatchObject({
        error: {
          type: 'internal_error',
          name: 'Error',
          message: 'decision boom',
          stack: expect.any(String),
        },
      });
      expect('provider_specific_fields' in s1PanicBody.error).toBe(false);
    });

    await Promise.all(bgPanic);
  });

  it('filters incompatible System One candidates before failover, returning 400 when none match and dispatching to an OpenAI candidate when available', async () => {
    const imageUrlRequest = JSON.stringify({
      model: 'public-decision',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/photo.png' }] }],
      questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
    });
    const collidingChoiceRequest = JSON.stringify({
      model: 'public-decision',
      input: 'Check the flag value.',
      questions: [{
        type: 'choice',
        name: 'flag',
        instructions: 'Which option?',
        choices: [
          { value: true, description: 'Boolean true' },
          { value: 'true', description: 'String true' },
        ],
      }],
    });

    // 1. System One-only model rejects incompatible OpenAI Decisions requests with 400 without dispatching.
    const envOnlyS1 = createTestPipelineEnv();
    const bgOnlyS1: Promise<unknown>[] = [];
    await seedDecisionModel(envOnlyS1, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_s1', sortOrder: 1 });

    const rejectedDispatches: string[] = [];
    const onlyS1App = mountDecisionApp(envOnlyS1, 'openai-decisions', bgOnlyS1);

    await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream }) => {
          rejectedDispatches.push(upstream.id);
          throw new Error('must not dispatch to incompatible candidate');
        },
      },
    }, async () => {
      const imageRes = await onlyS1App.request('http://localhost/decision', {
        method: 'POST',
        body: imageUrlRequest,
      });
      expect(imageRes.status).toBe(400);
      expect(await imageRes.json()).toEqual({
        error: {
          message: 'Model public-decision does not support this decision request: image 0 must be a base64 data URL to reach a System One target.',
          type: 'invalid_request_error',
        },
      });

      const choiceRes = await onlyS1App.request('http://localhost/decision', {
        method: 'POST',
        body: collidingChoiceRequest,
      });
      expect(choiceRes.status).toBe(400);
      expect(await choiceRes.json()).toEqual({
        error: {
          message: 'Model public-decision does not support this decision request: choice question flag has values that collapse to the same System One label.',
          type: 'invalid_request_error',
        },
      });
    });

    await Promise.all(bgOnlyS1);
    expect(rejectedDispatches).toEqual([]);
    expect(await envOnlyS1.repo.usage.listAll()).toHaveLength(0);
    expect(await envOnlyS1.repo.performance.listAll()).toHaveLength(0);
    expect(envOnlyS1.dumpStubs.stored[0]!.record.meta).toMatchObject({ status: 400, error: { kind: 'gateway' } });

    // 2. Mixed candidates (System One primary + OpenAI Decisions fallback) filter out System One and succeed on OpenAI Decisions.
    const envMixed = createTestPipelineEnv();
    const bgMixed: Promise<unknown>[] = [];
    await seedDecisionModel(envMixed, { protocol: 'typesafe-systemone' }, { upstreamId: 'up_s1', sortOrder: 1 });
    await seedDecisionModel(envMixed, { protocol: 'openai-decisions' }, { upstreamId: 'up_oai', sortOrder: 2 });

    const mixedDispatches: string[] = [];
    const mixedApp = mountDecisionApp(envMixed, 'openai-decisions', bgMixed);

    await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream, model }) => {
          const target = requireDecisionTarget(model);
          mixedDispatches.push(upstream.id);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 'gpt-6-luna',
                answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
                usage: { input_tokens: 15, output_tokens: 0 },
              }),
            ),
          };
        },
      },
    }, async () => {
      const mixedImageRes = await mixedApp.request('http://localhost/decision', {
        method: 'POST',
        body: imageUrlRequest,
      });
      expect(mixedImageRes.status).toBe(200);
      expect(await mixedImageRes.json()).toMatchObject({ model: 'gpt-6-luna' });

      const mixedChoiceRes = await mixedApp.request('http://localhost/decision', {
        method: 'POST',
        body: collidingChoiceRequest,
      });
      expect(mixedChoiceRes.status).toBe(200);
    });

    await Promise.all(bgMixed);
    expect(mixedDispatches).toEqual(['up_oai', 'up_oai']);
    const perfRows = await envMixed.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({ upstream: 'up_oai', requests: 2, errorsNoOutput: 0 });
  });

  it('translates between a Gemini Decisions client and a System One target in each direction', async () => {
    // Cross-dialect: Gemini client -> System One target.
    const envGemini = createTestPipelineEnv();
    const bgGemini: Promise<unknown>[] = [];
    await seedDecisionModel(envGemini, { protocol: 'typesafe-systemone' });
    const geminiApp = mountDecisionApp(envGemini, 'gemini-decisions', bgGemini);

    let upstreamBody: Record<string, unknown> | undefined;
    const geminiRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ model, payload }) => {
          const target = requireDecisionTarget(model);
          upstreamBody = serializeDecisionRequest(target.protocol, 'raw-decision', payload);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                model: 'microsoft-decision-1',
                answers: {
                  is_bug: { type: 'noul', noul: 0.92 },
                  team: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
                },
                usage: { input_tokens: 56, output_tokens: 1 },
              }),
            ),
          };
        },
      },
    }, () => geminiApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: [{ type: 'text', text: 'The API returns ' }, { type: 'text', text: '500 on every call.' }],
        questions: {
          is_bug: { type: 'noul', instructions: 'Is this a bug?' },
          team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', other: '' } },
        },
      }),
    }));

    expect(geminiRes.status).toBe(200);
    expect(await geminiRes.json()).toEqual({
      answers: {
        is_bug: { type: 'noul', noul: 0.92, confidence: 0.92 },
        team: { type: 'choice', choice: 'billing', confidence: 0.93, probabilities: { billing: 0.95, other: 0.05 } },
      },
      usage: { total_input_tokens: 56, total_output_tokens: 1 },
    });
    expect(upstreamBody).toEqual({
      model: 'raw-decision',
      state: 'The API returns 500 on every call.',
      questions: {
        is_bug: { type: 'noul', instructions: 'Is this a bug?' },
        team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', other: null } },
      },
    });
    await Promise.all(bgGemini);

    // Cross-dialect: System One client -> Gemini target.
    const envSystemOne = createTestPipelineEnv();
    const bgSystemOne: Promise<unknown>[] = [];
    await seedDecisionModel(envSystemOne, { protocol: 'gemini-decisions' });
    const systemOneApp = mountDecisionApp(envSystemOne, 'typesafe-systemone', bgSystemOne);

    const systemOneRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ model, payload }) => {
          const target = requireDecisionTarget(model);
          upstreamBody = serializeDecisionRequest(target.protocol, 'raw-decision', payload);
          return {
            'outbound.http.dialStartedAt': performance.now(),
            response: operationOk(
              { status: 200, headers: [['content-type', 'application/json']] },
              parseDecisionResponse(target.protocol, {
                answers: { is_bug: { type: 'noul', noul: 0.92, confidence: 0.92 } },
                usage: { total_input_tokens: 56, total_output_tokens: 0 },
              }),
            ),
          };
        },
      },
    }, () => systemOneApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: { ticket: 'T-1' },
        questions: { is_bug: { type: 'noul', instructions: 'Is this a bug?' } },
      }),
    }));

    expect(systemOneRes.status).toBe(200);
    expect(await systemOneRes.json()).toEqual({
      answers: { is_bug: { type: 'noul', noul: 0.92 } },
      usage: { input_tokens: 56, output_tokens: 0 },
    });
    expect(upstreamBody).toEqual({
      model: 'raw-decision',
      input: { type: 'text', text: '{"ticket":"T-1"}' },
      questions: { is_bug: { type: 'noul', instructions: 'Is this a bug?' } },
    });
    await Promise.all(bgSystemOne);
  });

  it('answers a Gemini Decisions client in the Google RPC error envelope', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'typesafe-systemone' });
    const app = mountDecisionApp(env, 'gemini-decisions', bg);

    const malformed = await app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-decision', input: 'x', questions: { q: { type: 'noul' } } }),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
      error: { code: 400, status: 'INVALID_ARGUMENT', message: expect.stringContaining('questions.q.instructions is required') },
    });

    const missing = await app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({ model: 'unknown-model', input: 'x', questions: { q: { type: 'noul', instructions: 'i' } } }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      error: { code: 404, status: 'NOT_FOUND', message: 'Model unknown-model is not available on any configured upstream.' },
    });

    const dispatched: string[] = [];
    const incompatible = await withUpstreamHandlers({
      custom: {
        decision: async ({ upstream }) => {
          dispatched.push(upstream.id);
          throw new Error('must not dispatch to an incompatible candidate');
        },
      },
    }, () => app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: [{ type: 'audio', uri: 'https://example.com/call.mp3', mime_type: 'audio/mpeg' }],
        questions: { q: { type: 'noul', instructions: 'Is the caller angry?' } },
      }),
    }));
    expect(incompatible.status).toBe(400);
    expect(await incompatible.json()).toMatchObject({
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Model public-decision does not support this decision request: audio evidence cannot reach a System One target.',
      },
    });
    expect(dispatched).toEqual([]);

    const panic = await withUpstreamHandlers({
      custom: {
        decision: async () => {
          throw new Error('decision boom');
        },
      },
    }, () => app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-decision', input: 'x', questions: { q: { type: 'noul', instructions: 'i' } } }),
    }));
    expect(panic.status).toBe(500);
    expect(await panic.json()).toMatchObject({ error: { code: 500, status: 'INTERNAL', message: 'decision boom' } });

    await Promise.all(bg);
  });

  it('answers a blocked Gemini prompt with 400 in the client envelope and passes it through to a Gemini client', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'gemini-decisions' });
    const systemOneApp = mountDecisionApp(env, 'typesafe-systemone', bg);
    const geminiApp = mountDecisionApp(env, 'gemini-decisions', bg);

    const blockedBody = {
      answers: {},
      prompt_feedback: { block_reason: 'safety', block_reason_message: 'Request blocked due to safety violations.' },
    };
    const systemOneRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ model }) => ({
          'outbound.http.dialStartedAt': performance.now(),
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json']] },
            parseDecisionResponse(requireDecisionTarget(model).protocol, blockedBody),
          ),
        }),
      },
    }, () => systemOneApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-decision', state: 'ok', questions: { flag: { type: 'noul', instructions: 'yes?' } } }),
    }));
    expect(systemOneRes.status).toBe(400);
    expect(await systemOneRes.json()).toEqual({
      error: {
        message: 'The upstream blocked the prompt under its input policy (safety: Request blocked due to safety violations.).',
        type: 'invalid_request_error',
      },
    });

    const geminiRes = await withUpstreamHandlers({
      custom: {
        decision: async ({ model }) => ({
          'outbound.http.dialStartedAt': performance.now(),
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json']] },
            parseDecisionResponse(requireDecisionTarget(model).protocol, blockedBody),
          ),
        }),
      },
    }, () => geminiApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({ model: 'public-decision', input: 'ok', questions: { flag: { type: 'noul', instructions: 'yes?' } } }),
    }));
    expect(geminiRes.status).toBe(200);
    expect(await geminiRes.json()).toEqual(blockedBody);

    await Promise.all(bg);
  });
});
