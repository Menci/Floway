import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../src/data-plane/pipelines/common/http-host.ts';
import { createDecisionEntry } from '../../../../src/data-plane/pipelines/decision/index.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../src/repo/models-cache-contract.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
} from '../common/test-fixtures.ts';
import { required } from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import type {
  DecisionProtocol,
  DecisionTarget,
  ModelPricing,
} from '@floway-dev/protocols/common';
import {
  serializeDecisionRequest,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import {
  defineUpstreamOpSpace,
  encodeJsonBody,
  OPTIONAL_FLAG_IDS,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type FlagDefaults,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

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

const createMockDecisionPlugin = (
  handler: (input: { payload: CanonicalDecisionRequest; target: DecisionTarget }) => {
    http: { status: number; statusText: string; headers: [string, string][] } | null;
    outcome: UpstreamOutcome<'decision'>;
  },
): UpstreamPlugin => {
  const space = defineUpstreamOpSpace<'decision'>();
  const pipeline = space.compose('mock:decision', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [space.stage.terminal({
      name: 'mock:decision',
      request: UPSTREAM_PIPELINE_REQUEST,
      response: { http: required, outcome: required },
      execute: async req => handler({
        payload: req.payload,
        target: req.model.decisionTarget!,
      }),
    })],
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { decision: pipeline },
    getModels: async () => [],
    runScheduledTask: async () => {},
  };
};

const mountDecisionApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  sourceProtocol: DecisionProtocol,
  plugins: readonly UpstreamPlugin[],
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  const entry = createDecisionEntry(sourceProtocol, plugins);
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/decision', c => servePipelineHttp(c, {
    entry,
    resolveBindings: () => env.bindings,
    waitUntil: () => p => { bg.push(p); },
    serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
  }));
  return app;
};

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
    const plugin = createMockDecisionPlugin(({ payload, target }) => {
      serializedUpstreamRequest = new TextDecoder().decode(
        encodeJsonBody(serializeDecisionRequest(target.protocol, 'raw-decision', payload)),
      );
      // Trailing zeroes on probability (`0.500000`) would be stripped by standard JSON.parse.
      return {
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
        outcome: {
          kind: 'result',
          value: utf8(
            '{"model":"s1","answers":{"is_bug":{"type":"noul","noul":0.500000}},"usage":{"input_tokens":56,"output_tokens":1}}',
          ),
        },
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

  it('forwards same-protocol bytes verbatim including malformed 2xx JSON fallback', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedDecisionModel(env, { protocol: 'typesafe-systemone' });

    const malformedApp = mountDecisionApp(env, 'typesafe-systemone', [createMockDecisionPlugin(() => ({
      http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
      outcome: { kind: 'result', value: utf8('not-json-same-dialect') },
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

    const unparseableApp = mountDecisionApp(envParse, 'openai-decisions', [createMockDecisionPlugin(() => ({
      http: { status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] },
      outcome: { kind: 'result', value: utf8('upstream is unavailable') },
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

    const renderFailApp = mountDecisionApp(envRender, 'typesafe-systemone', [createMockDecisionPlugin(() => ({
      http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
      outcome: {
        kind: 'result',
        value: utf8(JSON.stringify({
          model: 'raw-decision',
          answers: [{ type: 'refusal', name: 'flag' }],
          usage: { input_tokens: 33, output_tokens: 1 },
        })),
      },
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
