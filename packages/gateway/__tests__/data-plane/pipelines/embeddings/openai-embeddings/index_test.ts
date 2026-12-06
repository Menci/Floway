import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { servePipelineHttp } from '../../../../../src/data-plane/pipelines/common/http-host.ts';
import {
  createOpenAIEmbeddingsEntry,
  tokenUsageFromOpenAIEmbeddingsBody,
} from '../../../../../src/data-plane/pipelines/embeddings/openai-embeddings/index.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import { saveUpstreamForTest } from '../../../../repo/upstreams.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
} from '../../common/test-fixtures.ts';
import { required } from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  OPTIONAL_FLAG_IDS,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type FlagDefaults,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRequestPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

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

const createMockEmbeddingsPlugin = (
  handler: (input: {
    upstream: UpstreamSnapshot;
    model: UpstreamModel;
    payload: UpstreamRequestPayload<'openaiEmbeddings'>;
  }) => {
    http: { status: number; statusText: string; headers: [string, string][] } | null;
    outcome: UpstreamOutcome<'openaiEmbeddings'>;
    usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = defineUpstreamOpFacts<'openaiEmbeddings'>();
  const pipeline = space.compose('mock:openaiEmbeddings', {
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    tail: space.defineStage({
      name: 'mock:openaiEmbeddings',
      needs: UPSTREAM_PIPELINE_ENTRY,
      returns: { http: required, outcome: required },
      execute: async facts => handler({
        upstream: facts.upstream,
        model: facts.model,
        payload: facts.payload,
      }),
    }),
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { openaiEmbeddings: pipeline },
    getModels: async () => [],
    runScheduledTask: async () => {},
  };
};

const mountEmbeddingsApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  plugins: readonly UpstreamPlugin[],
  bg: Promise<unknown>[],
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  const entry = createOpenAIEmbeddingsEntry(plugins);
  const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/v1/embeddings', c => servePipelineHttp(c, {
    entry,
    resolveBindings: () => env.bindings,
    waitUntil: () => p => { bg.push(p); },
    serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
  }));
  return app;
};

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
    const plugin = createMockEmbeddingsPlugin(({ payload }) => {
      observedPayload = payload as Record<string, unknown>;
      return {
        http: {
          status: 200,
          statusText: 'OK',
          headers: [
            ['content-type', 'application/json; charset=utf-8'],
            ['x-request-id', 'req_emb_1'],
            ['set-cookie', 'secret=1'],
          ],
        },
        outcome: {
          kind: 'result',
          value: {
            object: 'list',
            model: 'text-embedding-3-small-raw',
            data: [{ object: 'embedding', index: 0, embedding: [0.25, 0.75] }],
            usage: { prompt_tokens: 12, total_tokens: 12 },
          },
        },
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
  });

  it('rejects invalid requests with 400 and distinguishes missing model (404) from unsupported model (400)', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedModel(env, 'up_chat', makeTestUpstreamModel({
      id: 'gpt-chat-only',
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
    }));

    const app = mountEmbeddingsApp(env, [createMockEmbeddingsPlugin(() => {
      throw new Error('must not dispatch');
    })], bg);

    const invalidJson = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: '{bad',
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toMatchObject({ error: { type: 'api_error' } });

    const missingModelField = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ input: 'hi' }),
    });
    expect(missingModelField.status).toBe(400);

    const missingCatalog = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'unknown-embed', input: 'hi' }),
    });
    expect(missingCatalog.status).toBe(404);
    expect(await missingCatalog.json()).toMatchObject({ error: { type: 'api_error' } });

    const wrongKind = await app.request('http://localhost/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-chat-only', input: 'hi' }),
    });
    expect(wrongKind.status).toBe(400);
    expect(await wrongKind.json()).toMatchObject({ error: { type: 'api_error' } });

    await Promise.all(bg);
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect(tokenUsageFromOpenAIEmbeddingsBody(null)).toBeNull();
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
    const failoverPlugin = createMockEmbeddingsPlugin(({ upstream }) => {
      attempts.push(upstream.id);
      if (upstream.id === 'up_1') {
        return {
          http: { status: 429, statusText: 'Too Many Requests', headers: [['retry-after', '5']] },
          outcome: {
            kind: 'error',
            error: {
              source: 'upstream',
              status: 429,
              headers: [['retry-after', '5']],
              body: encodeJsonBody({ error: { message: 'rate limited' } }),
            },
          },
        };
      }
      return {
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
        outcome: { kind: 'result', value: { data: [], usage: { prompt_tokens: 4 } } },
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
    const htmlErrorPlugin = createMockEmbeddingsPlugin(() => ({
      http: {
        status: 503,
        statusText: 'Service Unavailable',
        headers: [['content-type', 'text/html'], ['x-upstream-trace', 'tr-503']],
      },
      outcome: {
        kind: 'error',
        error: {
          source: 'upstream',
          status: 503,
          headers: [['content-type', 'text/html'], ['x-upstream-trace', 'tr-503']],
          body: utf8('<html>Bad Gateway</html>'),
        },
      },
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
    await Promise.all(bg);
  });
});
