import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import {
  DATA_PLANE_HTTP_ROUTES_BY_ID,
} from '../../../../src/data-plane/http/routes-table.ts';
import { servePipelineHttp } from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import { encodeUtf8 } from '../../../../src/data-plane/pipelines/common/lib/body-reader.ts';
import { createGatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { createOpenAIEmbeddingsHttpPipeline } from '../../../../src/data-plane/pipelines/embedding/openai-embeddings/http.ts';
import { openDumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '11'.repeat(32);

const makeUpstreamRecord = (id: string, baseUrl: string, sortOrder = 0): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl, apiKey: 'sk-up', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
});

const makeCustomEmbeddingsPlugin = (): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiEmbeddings'>();
  const pipeline = space.compose('test-custom:openai-embeddings', {
    entry: upstreamEntrySlots<'openaiEmbeddings'>(),
    exit: upstreamExitSlots<'openaiEmbeddings'>(),
    stages: [
      createUpstreamDialStage<'openaiEmbeddings'>({
        name: 'test-custom:openai-embeddings:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => {
          const baseUrl = (upstream.config as { baseUrl: string }).baseUrl;
          return {
            ok: true,
            value: {
              url: `${baseUrl}/v1/embeddings`,
              headers: [...headers, ['content-type', 'application/json']],
              body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
            },
          };
        },
        parse: defaultParseResponseConfig('openaiEmbeddings'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: { openaiEmbeddings: pipeline },
    getModels: async () => [],
  };
};

const setupEmbeddingsApp = async (options: {
  readonly fetcher: Fetcher;
  readonly plugins?: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly dumpRetentionSeconds?: number | null;
}) => {
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_embed',
    userId: user.id,
    name: 'embed-key',
    key: 'sk-embed-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: options.dumpRetentionSeconds ?? null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);

  const plugins = (options.plugins ?? { custom: makeCustomEmbeddingsPlugin() }) as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
  const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
  const background: Promise<unknown>[] = [];

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/embeddings', c => servePipelineHttp(c, {
    entry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiEmbeddings.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services: createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      fetcher: async () => options.fetcher,
      unwrappedFetcher: async () => options.fetcher,
    }),
  }));

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, apiKey, user, flush };
};

const registerModel = async (repo: InMemoryRepo, upstream: UpstreamRecord, model: UpstreamModel) => {
  await repo.upstreams.insert({
    upstream,
    modelsWrite: {
      models: [{ model, source: 'manual' }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

describe('embedding/openai-embeddings pipeline', () => {
  it('preserves upstream raw response bytes, parses request JSON normally, and records token usage, performance, and dump metadata', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    let capturedRequestText = '';
    const fetcher: Fetcher = async (_url, init) => {
      capturedRequestText = typeof init?.body === 'string'
        ? init.body
        : new TextDecoder().decode(init?.body as Uint8Array);
      return new Response(
        '{"object":"list","model":"embed-raw","data":[{"object":"embedding","index":0,"embedding":[1.0,0.1234567890123456789]}],"usage":{"prompt_tokens":12.0,"total_tokens":12.0}}',
        { status: 200, headers: { 'content-type': 'application/json', 'x-trace-id': 'emb-1' } },
      );
    };

    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_embed_dump',
      userId: user.id,
      name: 'embed-dump',
      key: 'sk-embed-dump',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);
    await registerModel(repo, makeUpstreamRecord('up-embed', 'https://embed.test'), {
      id: 'text-embedding-3',
      upstreamModelId: 'embed-raw',
      limits: {},
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
      pricing: { entries: [{ rates: { input_tokens: '0.000001' } }] },
    });

    const plugins = { custom: makeCustomEmbeddingsPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
    const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
    const background: Promise<unknown>[] = [];

    const appWithFetcher = new Hono<{ Variables: AuthVars }>();
    appWithFetcher.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    appWithFetcher.post('/v1/embeddings', async c => {
      const dump = openDumpAccumulator({
        apiKey,
        method: 'POST',
        path: '/v1/embeddings',
        headers: [],
        requestBody: new Uint8Array(0),
        repo,
      });
      const services = createGatewayServices({
        repo,
        runtimeLocation: 'TEST',
        plugins,
        serverSecret: SERVER_SECRET,
        dump,
        fetcher: async () => fetcher,
        unwrappedFetcher: async () => fetcher,
      });
      return await servePipelineHttp(c, {
        entry,
        panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiEmbeddings.panicResponse,
        plugins,
        repo,
        runtimeLocation: 'TEST',
        waitUntil: work => { background.push(work); },
        services,
      });
    });

    const response = await appWithFetcher.request('/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-client-secret' },
      body: '{"model":"text-embedding-3","input":"hello","extra_float":1.0}',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-trace-id')).toBe('emb-1');
    const rawResponseText = await response.text();
    expect(rawResponseText).toContain('[1.0,0.1234567890123456789]');
    expect(capturedRequestText).toContain('"extra_float":1');
    expect(capturedRequestText).toContain('"model":"embed-raw"');

    await Promise.all(background.splice(0));
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({
      model: 'text-embedding-3',
      modelKey: 'embed-raw',
      requests: 1,
      metrics: [{ metric: 'input_tokens', quantity: '12', unitPrice: '0.000001' }],
    });
    const perfRows = await repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]).toMatchObject({ operation: 'embeddings', requests: 1, neutral: 1, errorsNoOutput: 0 });
    expect(stubs.stored.at(-1)?.record.meta).toMatchObject({
      model: 'text-embedding-3',
      inputTokens: 12,
    });
  });

  it('fails over across candidates, records request-only usage when tokens are absent, and handles invalid/missing/upstream errors', async () => {
    const calls: string[] = [];
    const fetcher: Fetcher = async url => {
      calls.push(url);
      if (url.startsWith('https://up1.test')) {
        return new Response('temporary outage', { status: 503, headers: { 'x-up': 'first' } });
      }
      return Response.json({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.5] }] });
    };

    const { app, repo, flush } = await setupEmbeddingsApp({ fetcher });
    await registerModel(repo, makeUpstreamRecord('up-1', 'https://up1.test', 1), {
      id: 'embed-failover',
      upstreamModelId: 'embed-failover',
      limits: {},
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    });
    await registerModel(repo, makeUpstreamRecord('up-2', 'https://up2.test', 2), {
      id: 'embed-failover',
      upstreamModelId: 'embed-failover',
      limits: {},
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    });
    await registerModel(repo, makeUpstreamRecord('up-chat', 'https://chat.test', 3), {
      id: 'chat-only',
      upstreamModelId: 'chat-only',
      limits: {},
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    });

    // 1. Failover succeeds on candidate 2 and writes request-only usage when tokens omitted.
    const okRes = await app.request('/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'embed-failover', input: 'hi' }),
    });
    expect(okRes.status).toBe(200);
    expect(calls).toEqual(['https://up1.test/v1/embeddings', 'https://up2.test/v1/embeddings']);
    await flush();

    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ upstream: 'up-2', requests: 1, metrics: [] });

    const perfRows = await repo.performance.listAll();
    expect(perfRows.find(r => r.upstream === 'up-1')).toMatchObject({ errorsNoOutput: 1, neutral: 0 });
    expect(perfRows.find(r => r.upstream === 'up-2')).toMatchObject({ errorsNoOutput: 0, neutral: 1 });

    // 2. Invalid JSON -> 400.
    const badJson = await app.request('/v1/embeddings', { method: 'POST', body: '{bad' });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ error: { type: 'api_error' } });

    // 3. Missing model -> 400.
    const noModel = await app.request('/v1/embeddings', { method: 'POST', body: '{"input":"hi"}' });
    expect(noModel.status).toBe(400);

    // 4. Unknown model -> 404.
    const unknownModel = await app.request('/v1/embeddings', { method: 'POST', body: '{"model":"missing"}' });
    expect(unknownModel.status).toBe(404);
    expect(await unknownModel.json()).toMatchObject({ error: { type: 'api_error' } });

    // 5. Wrong kind -> 400.
    const wrongKind = await app.request('/v1/embeddings', { method: 'POST', body: '{"model":"chat-only"}' });
    expect(wrongKind.status).toBe(400);
    expect(await wrongKind.json()).toMatchObject({ error: { message: expect.stringContaining('/embeddings') } });
  });

  it('assembles cleanly with an empty {} plugin target map and returns a local 400', async () => {
    const { app, repo, flush } = await setupEmbeddingsApp({
      fetcher: async () => new Response('unreachable'),
      plugins: {},
    });
    await registerModel(repo, makeUpstreamRecord('up-empty', 'https://empty.test'), {
      id: 'embed-empty',
      upstreamModelId: 'embed-empty',
      limits: {},
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    });

    const res = await app.request('/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'embed-empty', input: 'hi' }),
    });
    expect(res.status).toBe(400);
    await flush();
  });

  it('returns 499 with dump.meta.error === null when aborted during an upstream error outcome', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const controller = new AbortController();
    const fetcher: Fetcher = async () => {
      controller.abort('client-disconnected');
      return Response.json(
        { error: { message: 'upstream failed after abort', type: 'server_error' } },
        { status: 500 },
      );
    };

    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_embed_abort',
      userId: user.id,
      name: 'embed-abort',
      key: 'sk-embed-abort',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: 3600,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);
    await registerModel(repo, makeUpstreamRecord('up-abort', 'https://embed-abort.test'), {
      id: 'text-embedding-3',
      upstreamModelId: 'embed-raw',
      limits: {},
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    });

    const dump = openDumpAccumulator({
      apiKey,
      method: 'POST',
      path: '/v1/embeddings',
      headers: [],
      requestBody: new Uint8Array(0),
      repo,
    })!;
    const errorSpy = vi.spyOn(dump, 'error');
    const plugins = { custom: makeCustomEmbeddingsPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      dump,
      fetcher: async () => fetcher,
      unwrappedFetcher: async () => fetcher,
    });
    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({ signal: controller.signal, waitUntil: p => { waitUntilWork.push(p); } });
    const entry = asEntry(createOpenAIEmbeddingsHttpPipeline(plugins));
    const call = host.run(entry, {
      'http.url': 'https://gateway.test/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encodeUtf8(JSON.stringify({ model: 'text-embedding-3', input: 'hello' })),
      'serve.startedAt': performance.now(),
      auth: { apiKey, user },
    }, { services });
    const answer = await call;
    host.discard(call);
    host.close();
    await Promise.all(waitUntilWork);

    expect(answer.http?.status).toBe(499);
    expect(answer.http?.headers).toEqual([]);
    expect(answer.http?.body).toEqual(new Uint8Array());
    expect(errorSpy).not.toHaveBeenCalled();

    const beforeWrite = stubs.stored.length;
    await dump.write({ status: 499, headers: [] });
    expect(stubs.stored[beforeWrite]?.record.meta.error).toBeNull();
    expect(await repo.performance.listAll()).toHaveLength(0);
  });
});
