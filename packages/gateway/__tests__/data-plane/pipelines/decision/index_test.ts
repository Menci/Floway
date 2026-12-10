import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/pipelines/common/lib/http-host.ts';
import { createDecisionEntry } from '../../../../src/data-plane/pipelines/decision/index.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../src/repo/models-cache-contract.ts';
import { initBackgroundSchedulerResolver } from '../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../src/runtime/bindings.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import { trackBackground } from '../../../test-utils/background-tracker.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamRegistrations,
} from '../common/test-fixtures.ts';
import { compose, defineTerminal, ok, optional, required } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import {
  encodeJsonBody,
  modelPricing,
  parseJSONWithRawNumbers,
  tokenPricingEntry,
  type DecisionProtocol,
  type DecisionTarget,
  type ModelPricing,
} from '@floway-dev/protocols/common';
import {
  serializeDecisionRequest,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import {
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeDecisionUpstream = (id = 'up_decision'): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Decision ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  flagOverrides: {},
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
  pricing?: ModelPricing,
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeDecisionUpstream());
  const stored = (await env.repo.upstreams.getById('up_decision'))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: 'up_decision',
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
        ...(pricing !== undefined ? { pricing } : {}),
      }),
    }],
  });
};

const createMockDecisionRegistration = (
  handler: (input: { payload: CanonicalDecisionRequest; target: DecisionTarget }) => UpstreamPipelineResponse<'decision'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:decision',
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:decision',
      request: {
        model: required<UpstreamModel>(),
        payload: required<CanonicalDecisionRequest>(),
      },
      response: {
        response: required<UpstreamPipelineResponse<'decision'>['response']>(),
        'outbound.http.head': required<UpstreamPipelineResponse<'decision'>['outbound.http.head']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          payload: req.payload,
          target: req.model.decisionTarget!,
        }),
      }),
    })],
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { decision: pipeline },
    getModels: async () => [],
  };
};

const mountDecisionApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  sourceProtocol: DecisionProtocol,
  registrations: readonly UpstreamRegistration[],
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initExternalResourceFetcher(async () => new Response(null, { status: 404 }));
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const entry = withUpstreamRegistrations(registrations, () => createDecisionEntry(sourceProtocol));
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/decision', c => servePipelineHttp(c, { entry }));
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
      { entries: [{ rates: { input_tokens: '0.000042' } }] },
    );

    let serializedUpstreamRequest = '';
    const plugin = createMockDecisionRegistration(({ payload, target }) => {
      serializedUpstreamRequest = new TextDecoder().decode(
        encodeJsonBody(serializeDecisionRequest(target.protocol, 'raw-decision', payload)),
      );
      // Trailing zeroes on probability (`0.500000`) would be stripped by standard JSON.parse.
      return {
        'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
        response: ok({
          kind: 'json',
          value: parseJSONWithRawNumbers(
            '{"model":"s1","answers":{"is_bug":{"type":"noul","noul":0.500000}},"usage":{"input_tokens":56,"output_tokens":1}}',
          ),
        }),
      };
    });

    // Cross-dialect: OpenAI Decisions client -> System One target.
    const openaiApp = mountDecisionApp(env, 'openai-decisions', [plugin], bg);
    const res = await openaiApp.request('http://localhost/decision', {
      method: 'POST',
      body: '{"model":"public-decision","input":[{"role":"user","content":[{"type":"input_json","data":{"amount":1.00}}]}],"questions":[{"type":"predicate","name":"is_bug","instructions":"Is this a bug?"}]}',
    });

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
      modelPricing(
        tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125' }),
        tokenPricingEntry(
          { input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25' },
          { inputTokens: { operator: 'gt', value: 272000 } },
        ),
      ),
    );

    const usages = [
      { input_tokens: 272000, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
      { input_tokens: 272001, input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 50000 }, output_tokens: 0 },
    ];
    let index = 0;
    const app = mountDecisionApp(env, 'openai-decisions', [createMockDecisionRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({
        kind: 'json',
        value: {
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
          usage: usages[index++]!,
        },
      }),
    }))], bg);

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

  it('rejects upstream usage whose cache counts exceed input_tokens with 502, failed perf, and no usage row', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'openai-decisions' });

    const app = mountDecisionApp(env, 'openai-decisions', [createMockDecisionRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({
        kind: 'json',
        value: {
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
          usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80, cache_write_tokens: 30 }, output_tokens: 0 },
        },
      }),
    }))], bg);

    const res = await app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    });
    expect(res.status).toBe(502);
    await Promise.all(bg);

    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect((await env.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({ status: 502, error: { kind: 'upstream' } });
  });

  it('forwards same-protocol bytes verbatim including malformed 2xx JSON fallback', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'typesafe-systemone' });

    const malformedApp = mountDecisionApp(env, 'typesafe-systemone', [createMockDecisionRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({ kind: 'text', text: 'not-json-same-dialect' }),
    }))], bg);

    const res = await malformedApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { flag: { type: 'noul', instructions: 'yes?' } },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('not-json-same-dialect');
    await Promise.all(bg);

    expect((await env.repo.usage.listAll())[0]!.metrics).toEqual([]);
    expect((await env.repo.performance.listAll())[0]!.errorsNoOutput).toBe(0);
  });

  it('converts cross-dialect parse and render failures into ordinary 502 upstream errors with failed perf, usage, and dump', async () => {
    const envParse = createTestPipelineEnv();
    const bgParse: Promise<unknown>[] = [];
    await seedDecisionModel(envParse, { protocol: 'typesafe-systemone' });

    const unparseableApp = mountDecisionApp(envParse, 'openai-decisions', [createMockDecisionRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'text/plain']] }),
      response: ok({ kind: 'text', text: 'upstream is unavailable' }),
    }))], bgParse);

    const parseRes = await unparseableApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    });
    expect(parseRes.status).toBe(502);
    await Promise.all(bgParse);
    expect((await envParse.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
    expect(envParse.dumpStubs.stored[0]!.record.meta).toMatchObject({ status: 502, error: { kind: 'upstream' } });

    // Cross-dialect render failure (OpenAI refusal cannot render to System One):
    // still bills already-parsed input_tokens and settles failed performance!
    const envRender = createTestPipelineEnv();
    const bgRender: Promise<unknown>[] = [];
    await seedDecisionModel(envRender, { protocol: 'openai-decisions' });

    const renderFailApp = mountDecisionApp(envRender, 'typesafe-systemone', [createMockDecisionRegistration(() => ({
      'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
      response: ok({
        kind: 'json',
        value: {
          model: 'raw-decision',
          answers: [{ type: 'refusal', name: 'flag' }],
          usage: { input_tokens: 33, output_tokens: 1 },
        },
      }),
    }))], bgRender);

    const renderRes = await renderFailApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'blocked content',
        questions: { flag: { type: 'noul', instructions: 'check?' } },
      }),
    });
    expect(renderRes.status).toBe(502);
    const body = await renderRes.json() as { error: { message: string } };
    expect(body.error.message).toContain('System One cannot express');

    await Promise.all(bgRender);
    const [usage] = await envRender.repo.usage.listAll();
    expect(usage!.requests).toBe(1);
    expect(usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '33', unitPrice: null }]);
    const [perf] = await envRender.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'decision', requests: 1, errorsNoOutput: 1 });
    expect(envRender.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-decision',
      error: { kind: 'upstream' },
    });
  });
});
