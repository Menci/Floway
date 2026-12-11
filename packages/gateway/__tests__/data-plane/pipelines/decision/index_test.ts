import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/hosts/http.ts';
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
import { compose, defineTerminal, optional, required } from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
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
  parseDecisionResponse,
  serializeDecisionRequest,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import {
  OPTIONAL_FLAG_IDS,
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  rawError,
  UPSTREAM_DECISION_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeDecisionUpstream = (id = 'up_decision', sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Decision ${id}`,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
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

const createMockDecisionRegistration = (
  handler: (input: {
    upstream: UpstreamSnapshot;
    payload: CanonicalDecisionRequest;
    target: DecisionTarget;
  }) => OperationResponse<'decision'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:decision',
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_DECISION_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:decision',
      request: {
        upstream: required<UpstreamSnapshot>(),
        payload: required<CanonicalDecisionRequest>(),
        decisionTarget: required<DecisionTarget>(),
      },
      response: {
        response: required<OperationResponse<'decision'>['response']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          upstream: req.upstream,
          payload: req.payload,
          target: req.decisionTarget,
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
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const decision = withUpstreamRegistrations(registrations, () => createDecisionEntry(sourceProtocol));
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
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
    const plugin = createMockDecisionRegistration(({ payload, target }) => {
      serializedUpstreamRequest = new TextDecoder().decode(
        encodeJsonBody(serializeDecisionRequest(target.protocol, 'raw-decision', payload)),
      );
      // Trailing zeroes on probability (`0.500000`) would be stripped by standard JSON.parse.
      const rawResponse = parseJSONWithRawNumbers(
        '{"model":"s1","answers":{"is_bug":{"type":"noul","noul":0.500000}},"usage":{"input_tokens":56,"output_tokens":1}}',
      ) as Record<string, unknown>;
      return {
        response: operationOk(
          { status: 200, headers: [['content-type', 'application/json']] },
          parseDecisionResponse(target.protocol, rawResponse),
        ),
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
    const app = mountDecisionApp(env, 'openai-decisions', [createMockDecisionRegistration(({ target }) => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json']] },
        parseDecisionResponse(target.protocol, {
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
          usage: usages[index++]!,
        }),
      ),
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

  it('leaves malformed 2xx decode errors unbilled with 502, failed perf, and upstream dump attribution', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'openai-decisions' });

    const app = mountDecisionApp(env, 'openai-decisions', [createMockDecisionRegistration(() => ({
      response: rawError(
        { status: 502, headers: [['content-type', 'application/json'], ['x-decision-trace', 'bad-usage']] },
        { kind: 'text', text: 'Cached tokens (110) exceed input_tokens (100)' },
      ),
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
    expect(res.headers.get('x-decision-trace')).toBe('bad-usage');
    expect(await res.json()).toEqual({
      error: {
        message: 'Cached tokens (110) exceed input_tokens (100)',
        type: 'api_error',
      },
    });
    await Promise.all(bg);

    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect((await env.repo.performance.listAll())[0]!.errorsNoOutput).toBe(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({ status: 502, error: { kind: 'upstream' } });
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
    const app = mountDecisionApp(env, 'typesafe-systemone', [createMockDecisionRegistration(({ target }) => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json']] },
        parseDecisionResponse(target.protocol, rawBody),
      ),
    }))], bg);

    const res = await app.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { flag: { type: 'noul', instructions: 'yes?' } },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(rawBody);
    await Promise.all(bg);

    expect((await env.repo.usage.listAll())[0]!.metrics).toEqual([]);
    expect((await env.repo.performance.listAll())[0]!.errorsNoOutput).toBe(0);
  });

  it('formats 502 render errors and panics as OpenAI internal errors on openai-decisions and flat internal errors on typesafe-systemone', async () => {
    // 1. Cross-dialect render failure on typesafe-systemone (OpenAI refusal cannot render to System One):
    // target metering bills the valid 2xx canonical input_tokens; translate-response returns flat internal_error 502.
    const envS1Render = createTestPipelineEnv();
    const bgS1Render: Promise<unknown>[] = [];
    await seedDecisionModel(envS1Render, { protocol: 'openai-decisions' });

    const s1RenderApp = mountDecisionApp(envS1Render, 'typesafe-systemone', [createMockDecisionRegistration(({ target }) => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json'], ['x-upstream-trace', 's1-refusal']] },
        parseDecisionResponse(target.protocol, {
          model: 'raw-decision',
          answers: [{ type: 'refusal', name: 'flag' }],
          usage: { input_tokens: 33, output_tokens: 1 },
        }),
      ),
    }))], bgS1Render);

    const s1RenderRes = await s1RenderApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'blocked content',
        questions: { flag: { type: 'noul', instructions: 'check?' } },
      }),
    });
    expect(s1RenderRes.status).toBe(502);
    expect(s1RenderRes.headers.get('x-upstream-trace')).toBe('s1-refusal');
    const s1RenderBody = await s1RenderRes.json() as { error: Record<string, unknown> };
    expect(s1RenderBody).toMatchObject({
      error: {
        type: 'internal_error',
        name: 'Error',
        message: expect.stringContaining('System One cannot express'),
        stack: expect.any(String),
      },
    });
    expect('provider_specific_fields' in s1RenderBody.error).toBe(false);

    await Promise.all(bgS1Render);
    const [s1Usage] = await envS1Render.repo.usage.listAll();
    expect(s1Usage!.requests).toBe(1);
    expect(s1Usage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '33', unitPrice: null }]);
    const [s1Perf] = await envS1Render.repo.performance.listAll();
    expect(s1Perf).toMatchObject({ operation: 'decision', requests: 1, errorsNoOutput: 0 });
    expect(envS1Render.dumpStubs.stored[0]!.record.meta).toMatchObject({
      status: 502,
      model: 'public-decision',
      error: { kind: 'upstream' },
    });

    // 2. Cross-dialect render failure on openai-decisions:
    // target metering bills the valid 2xx canonical input_tokens; translate-response returns OpenAI internal_error envelope.
    const envOpenAIRender = createTestPipelineEnv();
    const bgOpenAIRender: Promise<unknown>[] = [];
    await seedDecisionModel(envOpenAIRender, { protocol: 'typesafe-systemone' });

    const openaiRenderApp = mountDecisionApp(envOpenAIRender, 'openai-decisions', [createMockDecisionRegistration(() => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json'], ['x-upstream-trace', 'oai-render']] },
        {
          raw: { usage: { input_tokens: 19, output_tokens: 1 } },
          usage: { inputTokens: 19, outputTokens: 1 },
          get answers(): never {
            throw new Error('render exploded');
          },
        },
      ),
    }))], bgOpenAIRender);

    const openaiRenderRes = await openaiRenderApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    });
    expect(openaiRenderRes.status).toBe(502);
    expect(openaiRenderRes.headers.get('x-upstream-trace')).toBe('oai-render');
    const openaiRenderBody = await openaiRenderRes.json() as { error: Record<string, unknown> };
    expect(openaiRenderBody).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'render exploded',
        provider_specific_fields: {
          name: 'Error',
          stack: expect.any(String),
        },
      },
    });
    expect('name' in openaiRenderBody.error).toBe(false);

    await Promise.all(bgOpenAIRender);
    const [openaiUsage] = await envOpenAIRender.repo.usage.listAll();
    expect(openaiUsage!.requests).toBe(1);
    expect(openaiUsage!.metrics).toEqual([{ metric: 'input_tokens', quantity: '19', unitPrice: null }]);
    expect((await envOpenAIRender.repo.performance.listAll())[0]).toMatchObject({
      operation: 'decision',
      requests: 1,
      errorsNoOutput: 0,
    });

    // 3. Unhandled stage panics format as OpenAI internal_error on openai-decisions and flat internal_error on typesafe-systemone.
    const envPanic = createTestPipelineEnv();
    const bgPanic: Promise<unknown>[] = [];
    await seedDecisionModel(envPanic, { protocol: 'openai-decisions' });
    const throwingPlugin = createMockDecisionRegistration(() => {
      throw new Error('decision boom');
    });

    const openaiPanicApp = mountDecisionApp(envPanic, 'openai-decisions', [throwingPlugin], bgPanic);
    const openaiPanicRes = await openaiPanicApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Is this a bug?' }],
      }),
    });
    expect(openaiPanicRes.status).toBe(502);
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

    const s1PanicApp = mountDecisionApp(envPanic, 'typesafe-systemone', [throwingPlugin], bgPanic);
    const s1PanicRes = await s1PanicApp.request('http://localhost/decision', {
      method: 'POST',
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { flag: { type: 'noul', instructions: 'yes?' } },
      }),
    });
    expect(s1PanicRes.status).toBe(502);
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
    const onlyS1App = mountDecisionApp(envOnlyS1, 'openai-decisions', [createMockDecisionRegistration(({ upstream }) => {
      rejectedDispatches.push(upstream.id);
      throw new Error('must not dispatch to incompatible candidate');
    })], bgOnlyS1);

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
    const mixedApp = mountDecisionApp(envMixed, 'openai-decisions', [createMockDecisionRegistration(({ upstream, target }) => {
      mixedDispatches.push(upstream.id);
      return {
        response: operationOk(
          { status: 200, headers: [['content-type', 'application/json']] },
          parseDecisionResponse(target.protocol, {
            model: 'gpt-6-luna',
            answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }],
            usage: { input_tokens: 15, output_tokens: 0 },
          }),
        ),
      };
    })], bgMixed);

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

    await Promise.all(bgMixed);
    expect(mixedDispatches).toEqual(['up_oai', 'up_oai']);
    const perfRows = await envMixed.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({ upstream: 'up_oai', requests: 2, errorsNoOutput: 0 });
  });
});
