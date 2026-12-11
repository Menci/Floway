import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../../src/data-plane/hosts/http.ts';
import { createOpenAIEmbeddingsEntry } from '../../../../../src/data-plane/pipelines/embeddings/openai-embeddings/index.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { initBackgroundSchedulerResolver } from '../../../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../../../src/runtime/bindings.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import { trackBackground } from '../../../../test-utils/background-tracker.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamRegistrations,
} from '../../common/test-fixtures.ts';
import { compose, defineTerminal, err, optional, required } from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import {
  OPTIONAL_FLAG_IDS,
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type UpstreamModel,
  type ProtocolOpMap,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeCustomUpstreamRecord = (id: string, sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: `Upstream ${id}`,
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

const seedModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  upstreamId: string,
  model: UpstreamModel,
  sortOrder = 0,
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeCustomUpstreamRecord(upstreamId, sortOrder));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{ source: 'manual', model }],
  });
};

const createMockEmbeddingsRegistration = (
  handler: (input: {
    upstream: UpstreamSnapshot;
    model: UpstreamModel;
    payload: ProtocolOpMap['openaiEmbeddings']['request']['payload'];
  }) => OperationResponse<'openaiEmbeddings'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:openaiEmbeddings',
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:openaiEmbeddings',
      request: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap['openaiEmbeddings']['request']['payload']>(),
      },
      response: {
        response: required<OperationResponse<'openaiEmbeddings'>['response']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          upstream: req.upstream,
          model: req.model,
          payload: req.payload,
        }),
      }),
    })],
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { openaiEmbeddings: pipeline },
    getModels: async () => [],
  };
};

const mountEmbeddingsApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  registrations: readonly UpstreamRegistration[],
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const embeddings = withUpstreamRegistrations(registrations, () => createOpenAIEmbeddingsEntry());
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/v1/embeddings', c => servePipelineHttp(c, embeddings));
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/embeddings/openai-embeddings', () => {
  it('strips model from payload, forwards safe headers, bills prompt_tokens, and records performance & dump', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedModel(env, 'up_embed', makeTestUpstreamModel({
      id: 'text-embedding-3-small',
      upstreamModelId: 'text-embedding-3-small-raw',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      pricing: { entries: [{ rates: { input_tokens: '0.00000002' } }] },
    }));

    let observedPayload: Record<string, unknown> | undefined;
    const plugin = createMockEmbeddingsRegistration(({ payload }) => {
      observedPayload = payload;
      return {
        response: operationOk(
          {
            status: 200,
            headers: [
              ['content-type', 'application/json; charset=utf-8'],
              ['x-request-id', 'req_emb_1'],
              ['set-cookie', 'secret=1'],
            ],
          },
          {
            object: 'list',
            model: 'text-embedding-3-small-raw',
            data: [{ object: 'embedding', index: 0, embedding: [0.25, 0.75] }],
            usage: { prompt_tokens: 12, total_tokens: 12 },
          },
        ),
      };
    });

    const app = mountEmbeddingsApp(env, [plugin], bg);
    const res = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: 'hello', encoding_format: 'float' }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('req_emb_1');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toMatchObject({
      object: 'list',
      data: [{ index: 0, embedding: [0.25, 0.75] }],
    });

    expect(observedPayload).toEqual({ input: 'hello', encoding_format: 'float' });
    expect('model' in observedPayload!).toBe(false);

    await Promise.all(bg);
    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.metrics).toEqual([
      { metric: 'input_tokens', quantity: '12', unitPrice: '0.00000002' },
    ]);

    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({ operation: 'embeddings', requests: 1, errorsNoOutput: 0 });

    expect(env.dumpStubs.stored).toHaveLength(1);
    expect(env.dumpStubs.stored[0]!.record.meta).toMatchObject({
      model: 'text-embedding-3-small',
      inputTokens: 12,
      status: 200,
    });

    // Upstream response omitting `usage` settles request-only with empty metrics.
    const envNoUsage = createTestPipelineEnv();
    const bgNoUsage: Promise<unknown>[] = [];
    await seedModel(envNoUsage, 'up_embed', makeTestUpstreamModel({
      id: 'text-embedding-3-small',
      upstreamModelId: 'text-embedding-3-small-raw',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    }));
    const noUsageApp = mountEmbeddingsApp(envNoUsage, [createMockEmbeddingsRegistration(() => ({
      response: operationOk(
        { status: 200, headers: [['content-type', 'application/json']] },
        { object: 'list', model: 'text-embedding-3-small-raw', data: [] },
      ),
    }))], bgNoUsage);
    const noUsageRes = await noUsageApp.request('http://localhost/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' }),
    });
    expect(noUsageRes.status).toBe(200);
    await Promise.all(bgNoUsage);
    expect((await envNoUsage.repo.usage.listAll())[0]!.metrics).toEqual([]);
  });

  it('rejects invalid requests with 400 and distinguishes missing model (404) from unsupported model (400)', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedModel(env, 'up_chat', makeTestUpstreamModel({
      id: 'gpt-chat-only',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
    }));

    const app = mountEmbeddingsApp(env, [createMockEmbeddingsRegistration(() => {
      throw new Error('must not dispatch');
    })], bg);

    const invalidJson = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: '{bad',
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

    const missingModelField = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ input: 'hi' }),
    });
    expect(missingModelField.status).toBe(400);
    expect(await missingModelField.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

    const missingCatalog = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'unknown-embed', input: 'hi' }),
    });
    expect(missingCatalog.status).toBe(404);
    expect(await missingCatalog.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

    const wrongKind = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-chat-only', input: 'hi' }),
    });
    expect(wrongKind.status).toBe(400);
    expect(await wrongKind.json()).toMatchObject({ error: { type: 'invalid_request_error' } });

    await Promise.all(bg);
    expect(await env.repo.usage.listAll()).toHaveLength(0);
  });

  it('fails over across candidates and wraps upstream non-JSON errors in JSON envelope', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedModel(env, 'up_1', makeTestUpstreamModel({
      id: 'embed-shared',
      upstreamModelId: 'embed-1',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    }), 1);
    await seedModel(env, 'up_2', makeTestUpstreamModel({
      id: 'embed-shared',
      upstreamModelId: 'embed-2',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    }), 2);

    const attempts: string[] = [];
    const failoverPlugin = createMockEmbeddingsRegistration(({ upstream }) => {
      attempts.push(upstream.id);
      if (upstream.id === 'up_1') {
        return {
          response: err({
            kind: 'raw',
            head: { status: 429, headers: [['retry-after', '5']] },
            body: { kind: 'json', value: { error: { message: 'rate limited' } } },
          }),
        };
      }
      return {
        response: operationOk(
          { status: 200, headers: [['content-type', 'application/json']] },
          { object: 'list', model: 'embed-2', data: [], usage: { prompt_tokens: 4, total_tokens: 4 } },
        ),
      };
    });

    const app = mountEmbeddingsApp(env, [failoverPlugin], bg);
    const okRes = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'embed-shared', input: 'hi' }),
    });
    expect(okRes.status).toBe(200);
    expect(attempts).toEqual(['up_1', 'up_2']);
    await Promise.all(bg);

    const perfRows = await env.repo.performance.listAll();
    expect(perfRows.find(r => r.upstream === 'up_1')?.errorsNoOutput).toBe(1);
    expect(perfRows.find(r => r.upstream === 'up_2')?.errorsNoOutput).toBe(0);

    // Exhausted non-JSON upstream error gets wrapped in JSON envelope preserving status & text.
    const htmlErrorPlugin = createMockEmbeddingsRegistration(() => ({
      response: err({
        kind: 'raw',
        head: {
          status: 503,
          headers: [['content-type', 'text/html'], ['x-upstream-trace', 'tr-503']],
        },
        body: { kind: 'text', text: '<html>Bad Gateway</html>' },
      }),
    }));

    const errApp = mountEmbeddingsApp(env, [htmlErrorPlugin], bg);
    const errRes = await errApp.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'embed-shared', input: 'hi' }),
    });
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get('content-type')).toContain('application/json');
    expect(errRes.headers.get('x-upstream-trace')).toBe('tr-503');
    expect(await errRes.json()).toEqual({
      error: { message: '<html>Bad Gateway</html>', type: 'api_error' },
    });

    // Unhandled upstream panic returns HTTP 502 with the OpenAI internal error envelope.
    const panicApp = mountEmbeddingsApp(env, [createMockEmbeddingsRegistration(() => {
      throw new Error('embeddings panic');
    })], bg);
    const panicRes = await panicApp.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'embed-shared', input: 'hi' }),
    });
    expect(panicRes.status).toBe(502);
    expect(await panicRes.json()).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'embeddings panic',
        provider_specific_fields: {
          name: 'Error',
        },
      },
    });
    await Promise.all(bg);
  });
});
