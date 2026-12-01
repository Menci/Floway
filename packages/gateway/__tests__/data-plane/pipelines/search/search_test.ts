import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../src/data-plane/pipelines/common/facts.ts';
import type {
  ConfiguredWebSearchBackend,
  WebSearchBackend,
  WebSearchConfig,
} from '../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import {
  createGatewayServices,
  createSubRequestServices,
  type GatewayServices,
} from '../../../../src/data-plane/pipelines/common/services.ts';
import { stripAuthHeadersStage } from '../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { createOpenAIEmbeddingsHttpPipeline } from '../../../../src/data-plane/pipelines/embedding/openai-embeddings/http.ts';
import { createAlphaSearchHttpPipeline } from '../../../../src/data-plane/pipelines/search/alpha-search/http.ts';
import { createAlphaSearchOperationEntry } from '../../../../src/data-plane/pipelines/search/alpha-search/operation.ts';
import { createJinaWebSearchBackend } from '../../../../src/data-plane/pipelines/search/local-web-search/lib/jina.ts';
import { createMicrosoftWebIqWebSearchBackend } from '../../../../src/data-plane/pipelines/search/local-web-search/lib/microsoft-web-iq.ts';
import { parseWebSearchOperations } from '../../../../src/data-plane/pipelines/search/local-web-search/lib/operations.ts';
import { createTavilyWebSearchBackend } from '../../../../src/data-plane/pipelines/search/local-web-search/lib/tavily.ts';
import { truncateUtf8 } from '../../../../src/data-plane/pipelines/search/local-web-search/lib/truncate.ts';
import {
  localWebSearchFetchPageEntry,
  localWebSearchQueryEntry,
} from '../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
  type Pipeline,
} from '@floway-dev/pipeline';
import { parseJSONWithRawNumbers } from '@floway-dev/protocols/common';
import { withMockedFetch } from '@floway-dev/test-utils';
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

const backendOverrideState: { current: ((config: WebSearchConfig) => ConfiguredWebSearchBackend) | undefined } = {
  current: undefined,
};

vi.mock('../../../../src/data-plane/pipelines/search/local-web-search/lib/backend.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../../../../src/data-plane/pipelines/search/local-web-search/lib/backend.ts')>();
  return {
    ...original,
    resolveConfiguredWebSearchBackend: (config: WebSearchConfig) =>
      backendOverrideState.current !== undefined
        ? backendOverrideState.current(config)
        : original.resolveConfiguredWebSearchBackend(config),
  };
});

const SERVER_SECRET = '66'.repeat(32);

const wrapSearchAndBillableHttpEntry = (
  searchHandler: Pipeline<
    HttpPipelineEntryInput,
    HttpPipelineEntryOutput,
    GatewayServices,
    keyof HttpPipelineEntryInput,
    keyof HttpPipelineEntryOutput
  >,
  billableHandler: Pipeline<
    HttpPipelineEntryInput,
    HttpPipelineEntryOutput,
    GatewayServices,
    keyof HttpPipelineEntryInput,
    keyof HttpPipelineEntryOutput
  >,
): HttpPipelineEntry => asEntry(gatewayBaseFacts.compose('test-search-http-entry', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [stripAuthHeadersStage],
  ending: gatewayBaseFacts.defineStage({
    name: 'test-search-dispatch',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
    },
    into: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    execute: async (facts, scope) => {
      const target = new URL(facts['http.url']).pathname === '/v1/alpha/search'
        ? scope.into.alphaSearch!
        : scope.into.openaiEmbeddings!;
      return await target(facts);
    },
  }),
  targets: {
    alphaSearch: searchHandler,
    openaiEmbeddings: billableHandler,
  },
}));

const makeAlphaSearchPlugin = (): UpstreamPlugin => {
  const space = upstreamOperationFacts<'alphaSearch'>();
  const pipeline = space.compose('test-custom:alpha-search', {
    entry: upstreamEntrySlots<'alphaSearch'>(),
    exit: upstreamExitSlots<'alphaSearch'>(),
    stages: [
      createUpstreamDialStage<'alphaSearch'>({
        name: 'test-custom:alpha-search:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => ({
          ok: true,
          value: {
            url: `${(upstream.config as { baseUrl: string }).baseUrl}/v1/alpha/search`,
            headers: [...headers, ['content-type', 'application/json']],
            body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
          },
        }),
        parse: defaultParseResponseConfig('alphaSearch'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: { alphaSearch: pipeline },
    getModels: async () => [],
  };
};

const setupSearchEnv = async (options: {
  readonly webSearchConfig: WebSearchConfig;
  readonly fetcher?: Fetcher;
  readonly apiKeyOverrides?: Partial<ApiKey>;
  readonly upstreamKind?: UpstreamKind;
  readonly plugins?: Readonly<Record<UpstreamKind, UpstreamPlugin>>;
}) => {
  const repo = new InMemoryRepo();
  await repo.webSearchConfig.save(options.webSearchConfig);
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_search',
    userId: user.id,
    name: 'search-key',
    key: 'sk-search-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
    ...options.apiKeyOverrides,
  };
  await repo.apiKeys.save(apiKey);

  const upstream: UpstreamRecord = {
    id: 'up_alpha',
    kind: options.upstreamKind ?? 'custom',
    name: 'Alpha Search Upstream',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: { baseUrl: 'https://search.example.com', apiKey: 'sk-search', endpoints: {}, ingressHeadersRules: [] },
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
  };
  const model: UpstreamModel = {
    id: 'gpt-search',
    upstreamModelId: 'gpt-search',
    limits: {},
    kind: 'chat',
    endpoints: { openaiResponses: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
  };
  await repo.upstreams.insert({
    upstream,
    modelsWrite: {
      models: [{ model, source: 'manual' }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });

  const fetcher: Fetcher = options.fetcher ?? (async () => Response.json({ encrypted_output: null, output: 'ok' }));
  const plugins = options.plugins ?? ({ custom: makeAlphaSearchPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>);
  const services = createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => fetcher,
    unwrappedFetcher: async () => fetcher,
  });
  const background: Promise<unknown>[] = [];
  const entry = wrapSearchAndBillableHttpEntry(
    createAlphaSearchHttpPipeline(plugins),
    createOpenAIEmbeddingsHttpPipeline(plugins),
  );

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', (await repo.apiKeys.getById(apiKey.id)) ?? apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/alpha/search', c => servePipelineHttp(c, {
    entry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.alphaSearch.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, apiKey, user, plugins, services, flush };
};

describe('search/alpha-search HTTP & operation pipelines', () => {
  it('relays passthrough alpha search, enforces model/upstream permissions, forwards only x-codex-turn-metadata, and writes zero billing or perf entries', async () => {
    let observedHeaders: Headers | undefined;
    let observedBody: Record<string, unknown> | undefined;
    const upstreamResponse = {
      encrypted_output: 'opaque-blob',
      output: 'upstream result text',
      results: [{ type: 'text_result', ref_id: 'turn0search0', url: 'https://example.com', title: 'Example', snippet: 'Snippet' }],
    };

    const { app, repo, apiKey, user, plugins, services, flush } = await setupSearchEnv({
      webSearchConfig: {
        backend: 'disabled',
        tavily: { apiKey: '' },
        microsoftWebIq: { apiKey: '' },
        jina: { apiKey: '' },
        passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_alpha', model: 'gpt-search' },
      },
      fetcher: async (_url, init) => {
        observedHeaders = new Headers(init?.headers);
        observedBody = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<string, unknown>;
        return Response.json(upstreamResponse);
      },
    });

    // 1. HTTP passthrough succeeds, replaces caller model, forwards only x-codex-turn-metadata.
    const res = await app.request('/v1/alpha/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-codex-turn-metadata': '{"turn_id":"turn-1"}',
        'x-debug-ignored': 'drop-me',
      },
      body: JSON.stringify({
        id: 'session-1',
        model: 'caller-model',
        commands: { search_query: [{ q: 'Floway' }] },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(upstreamResponse);
    expect(observedBody).toEqual({
      id: 'session-1',
      model: 'gpt-search',
      commands: { search_query: [{ q: 'Floway' }] },
    });
    expect(observedHeaders?.get('x-codex-turn-metadata')).toBe('{"turn_id":"turn-1"}');
    expect(observedHeaders?.get('x-debug-ignored')).toBeNull();
    await flush();

    // Zero billing or performance entries recorded for alphaSearch.
    expect(await repo.usage.listAll()).toHaveLength(0);
    expect(await repo.performance.listAll()).toHaveLength(0);

    // 2. Checked operation.ts entry via scope.run (zero serve.startedAt, exact { http, outcome } exit).
    const opEntry = createAlphaSearchOperationEntry(plugins);
    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { waitUntilWork.push(p); } });
    const call = host.run(opEntry, {
      'http.headers': [['x-codex-turn-metadata', '{"turn_id":"turn-2"}']],
      auth: { apiKey, user },
      requestedModel: 'gpt-search',
      upstreamId: 'up_alpha',
      payload: { id: 'sub-1', commands: { search_query: [{ q: 'hello' }] } },
    }, { services: createSubRequestServices(services) });
    const ans = await call;
    expect(Object.keys(ans).sort()).toEqual(['http', 'outcome']);
    expect(ans.outcome).toMatchObject({ kind: 'result', value: upstreamResponse });
    host.discard(call);
    host.close();
    await Promise.all(waitUntilWork);
    expect(await repo.usage.listAll()).toHaveLength(0);

    // 3. Excluded upstreamIds on API key returns identical 404 without hitting upstream.
    await repo.apiKeys.save({ ...apiKey, upstreamIds: [] });
    const denied = await app.request('/v1/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commands: { search_query: [{ q: 'Floway' }] } }),
    });
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual({ error: { message: 'Search model not found.', type: 'api_error' } });
  });

  it('executes local mode search_query, open, and find through checked localWebSearch entries and records webSearchUsage', async () => {
    const { app, repo, flush } = await setupSearchEnv({
      webSearchConfig: {
        backend: 'tavily',
        tavily: { apiKey: 'tvly-test-key' },
        microsoftWebIq: { apiKey: '' },
        jina: { apiKey: '' },
        passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
      },
    });

    await withMockedFetch(
      async request => {
        if (request.url === 'https://api.tavily.com/search') {
          const payload = await request.json() as Record<string, unknown>;
          expect(payload.include_domains).toEqual(['example.com']);
          expect(payload.max_results).toBe(10);
          return Response.json({
            results: [{ url: 'https://example.com/a', title: 'Example A', content: 'snippet A about Floway' }],
          });
        }
        if (request.url === 'https://api.tavily.com/extract') {
          return Response.json({
            results: [{ url: 'https://example.com/a', title: 'Example A', raw_content: 'Line 1 Floway docs line 2' }],
            failed_results: [],
          });
        }
        throw new Error(`Unexpected fetch ${request.url}`);
      },
      async () => {
        const res = await app.request('/v1/alpha/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            settings: { filters: { allowed_domains: ['example.com', 'other.com'] } },
            commands: {
              response_length: 'short',
              search_query: [{ q: 'Floway', domains: ['example.com', 'blocked.com'], recency: 7 }],
              open: [{ ref_id: 'https://example.com/a' }],
              find: [{ ref_id: 'https://example.com/a', pattern: 'Floway' }],
            },
          }),
        });
        expect(res.status).toBe(200);
        const body = await res.json() as { encrypted_output: null; output: string };
        expect(body.encrypted_output).toBeNull();
        expect(body.output).toContain('Search results for "Floway"');
        expect(body.output).toContain('Line 1 Floway docs line 2');
        expect(body.output).toContain('1 match for pattern: `Floway`');

        // Unsupported feature returns in-band message (200).
        const unsup = await app.request('/v1/alpha/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ commands: { click: [{ id: 1 }] } }),
        });
        expect(unsup.status).toBe(200);
        expect(await unsup.json()).toMatchObject({
          encrypted_output: null,
          output: expect.stringContaining('commands.click'),
        });
      },
    );

    await flush();
    const wsUsage = await repo.webSearchUsage.listAll();
    expect(wsUsage.find(u => u.action === 'search')).toMatchObject({ backend: 'tavily', requests: 1 });
    expect(wsUsage.find(u => u.action === 'fetch_page')).toMatchObject({ backend: 'tavily', requests: 1 });
  });

  it('parses JSON.rawJSON recency numbers, checks alphaSearch capability via plugins map, and cancels siblings cleanly without unhandled rejections on parallel panic', async () => {
    // 1. JSON.rawJSON numeric `recency` survives parseJSONWithRawNumbers.
    const rawCommands = parseJSONWithRawNumbers('{"search_query":[{"q":"Floway","recency":7.0}]}') as Record<string, unknown>;
    expect(parseWebSearchOperations(rawCommands)).toEqual({
      kind: 'ops',
      ops: [{ kind: 'search', arrayIndex: 0, query: 'Floway', recencyDays: 7 }],
    });

    // 2. Passthrough support is derived from plugin `pipelines.alphaSearch` rather than hardcoded kinds.
    const unsupportedPlugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: flagDefaultsForKind('custom'),
      pipelines: {},
      getModels: async () => [],
    };
    const unsupportedEnv = await setupSearchEnv({
      webSearchConfig: {
        backend: 'disabled',
        tavily: { apiKey: '' },
        microsoftWebIq: { apiKey: '' },
        jina: { apiKey: '' },
        passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_alpha', model: 'gpt-search' },
      },
      plugins: { custom: unsupportedPlugin } as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
    });
    const unsupportedRes = await unsupportedEnv.app.request('/v1/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commands: { search_query: [{ q: 'Floway' }] } }),
    });
    expect(unsupportedRes.status).toBe(400);
    expect(await unsupportedRes.json()).toEqual({
      error: { message: 'Selected upstream does not support OpenAI search passthrough.', type: 'api_error' },
    });

    // 3. Parallel search_query panic cancels sibling sub-request calls cleanly with zero unhandled rejections.
    let resolveSiblingAborted = false;
    let rejectSiblingAborted = false;
    const startedQueries: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      backendOverrideState.current = () => ({
        type: 'enabled',
        backend: 'tavily',
        impl: {
          search: async req => {
            startedQueries.push(req.query);
            if (req.query === 'panic-first') {
              await new Promise(resolve => setTimeout(resolve, 10));
              throw new Error('parallel search backend boom');
            }
            return await new Promise((resolve, reject) => {
              const onAbort = (): void => {
                if (req.query === 'pending-resolve') {
                  resolveSiblingAborted = true;
                  queueMicrotask(() => {
                    resolve({ type: 'error', errorCode: 'unavailable', message: 'aborted' });
                  });
                } else {
                  rejectSiblingAborted = true;
                  queueMicrotask(() => {
                    reject(new Error('sibling aborted'));
                  });
                }
              };
              if (req.signal?.aborted) {
                onAbort();
                return;
              }
              req.signal?.addEventListener('abort', onAbort, { once: true });
            });
          },
          fetchPage: async () => ({ type: 'ok', pages: [], failures: [] }),
        },
      });

      const panicEnv = await setupSearchEnv({
        webSearchConfig: {
          backend: 'tavily',
          tavily: { apiKey: 'tvly-test-key' },
          microsoftWebIq: { apiKey: '' },
          jina: { apiKey: '' },
          passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
        },
      });

      const panicRes = await panicEnv.app.request('/v1/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commands: {
            search_query: [
              { q: 'panic-first' },
              { q: 'pending-resolve' },
              { q: 'pending-reject' },
            ],
          },
        }),
      });
      expect(panicRes.status).toBe(500);
      expect(await panicRes.text()).toContain('parallel search backend boom');
      await panicEnv.flush();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(startedQueries).toEqual(['panic-first', 'pending-resolve', 'pending-reject']);
      expect(resolveSiblingAborted).toBe(true);
      expect(rejectSiblingAborted).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      backendOverrideState.current = undefined;
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('search/local-web-search split entries & migrated backends', () => {
  it('runs split non-HTTP query/fetchPage entries with pageCache reuse, zero HTTP facts, abort-first handling, and detached usage recording', async () => {
    const repo = new InMemoryRepo();
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = {
      id: 'key_local_ws',
      userId: user.id,
      name: 'local-ws',
      key: 'sk-local-ws',
      serverSecret: SERVER_SECRET,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      randomizeUpstreams: false,
      deletedAt: null,
      dumpRetentionSeconds: null,
      openaiResponsesRetentionSeconds: 0,
    };
    await repo.apiKeys.save(apiKey);

    const searchCalls: string[] = [];
    const fetchPageCalls: (readonly string[])[] = [];
    const stubBackend: WebSearchBackend = {
      search: async req => {
        searchCalls.push(req.query);
        return {
          type: 'ok',
          results: [{ source: 'https://docs.test/1', title: 'Doc 1', content: [{ type: 'text', text: 'body' }] }],
        };
      },
      fetchPage: async req => {
        fetchPageCalls.push(req.urls);
        return {
          type: 'ok',
          pages: req.urls.map(url => ({ url, title: 'Title', content: `page:${url}`, truncated: false, fullContentBytes: 16 })),
          failures: [],
        };
      },
    };

    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins: {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>,
      serverSecret: SERVER_SECRET,
      fetcher: async () => async () => new Response('ok'),
      unwrappedFetcher: async () => async () => new Response('ok'),
    });

    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { waitUntilWork.push(p); } });

    // Rejects HTTP facts (`http.headers`) at checkEntry!
    expect(() => host.run(
      localWebSearchQueryEntry,
      {
        auth: { apiKey, user },
        backend: stubBackend,
        backendName: 'tavily',
        request: { query: 'test' },
        'http.headers': [],
      } as never,
      { services },
    )).toThrow(/undeclared "http\.headers"/);

    // 1. Query entry returns exact `{ result }` and detaches usage.
    const qCall = host.run(localWebSearchQueryEntry, {
      auth: { apiKey, user },
      backend: stubBackend,
      backendName: 'tavily',
      request: { query: 'floway pipeline' },
    }, { services });
    const qAns = await qCall;
    expect(Object.keys(qAns)).toEqual(['result']);
    expect(qAns.result).toMatchObject({ type: 'ok' });
    host.discard(qCall);

    // 2. First fetchPage populates shared pageCache; second fetchPage reuses cached URL and fetches only the new URL!
    const fpCall1 = host.run(localWebSearchFetchPageEntry, {
      auth: { apiKey, user },
      backend: stubBackend,
      backendName: 'tavily',
      request: { urls: ['https://docs.test/1'] },
    }, { services });
    const fpAns1 = await fpCall1;
    expect(Object.keys(fpAns1)).toEqual(['result']);
    expect(fpAns1.result).toMatchObject({ type: 'ok', pages: [{ url: 'https://docs.test/1', content: 'page:https://docs.test/1' }] });
    host.discard(fpCall1);

    const fpCall2 = host.run(localWebSearchFetchPageEntry, {
      auth: { apiKey, user },
      backend: stubBackend,
      backendName: 'tavily',
      request: { urls: ['https://docs.test/1', 'https://docs.test/2'] },
    }, { services });
    const fpAns2 = await fpCall2;
    expect(fpAns2.result.type).toBe('ok');
    if (fpAns2.result.type === 'ok') {
      expect(fpAns2.result.pages.map(p => p.url)).toEqual(['https://docs.test/1', 'https://docs.test/2']);
    }
    host.discard(fpCall2);

    // Third call with all-cached URL hits backend 0 times.
    const fpCall3 = host.run(localWebSearchFetchPageEntry, {
      auth: { apiKey, user },
      backend: stubBackend,
      backendName: 'tavily',
      request: { urls: ['https://docs.test/1'] },
    }, { services });
    await fpCall3;
    host.discard(fpCall3);
    host.close();

    // 3. Pre-aborted signal returns `{ type: 'error', errorCode: 'unavailable' }` (no `kind: 'abort'` arm), calls backend 0 times, and writes 0 usage rows.
    const aborted = new AbortController();
    aborted.abort('client-gone');
    const abortedHost = createHostScope({ signal: aborted.signal, waitUntil: p => { waitUntilWork.push(p); } });
    const abortedCall = abortedHost.run(localWebSearchQueryEntry, {
      auth: { apiKey, user },
      backend: stubBackend,
      backendName: 'tavily',
      request: { query: 'never-sent' },
    }, { services });
    const abortedAns = await abortedCall;
    expect(abortedAns.result).toMatchObject({ type: 'error', errorCode: 'unavailable' });
    abortedHost.discard(abortedCall);
    abortedHost.close();

    await Promise.all(waitUntilWork);
    expect(searchCalls).toEqual(['floway pipeline']);
    expect(fetchPageCalls).toEqual([['https://docs.test/1'], ['https://docs.test/2']]);
    const wsUsage = await repo.webSearchUsage.listAll();
    expect(wsUsage.find(u => u.action === 'search')).toMatchObject({ requests: 1 });
    expect(wsUsage.find(u => u.action === 'fetch_page')).toMatchObject({ requests: 2 });
  });

  it('migrates Tavily, Jina, Microsoft Web IQ backends and UTF-8 truncation cleanly without isAbortError', async () => {
    // UTF-8 codepoint boundary truncation
    const trunc = truncateUtf8('你好世界', 7);
    expect(trunc).toEqual({ content: '你好', truncated: true, fullContentBytes: 12 });

    // Tavily
    const tavily = createTavilyWebSearchBackend('k', {
      fetch: async () => Response.json({ results: [{ url: 'https://a.test', title: 'A', content: 'hello' }] }),
    });
    expect(await tavily.search({ query: 'hi' })).toMatchObject({ type: 'ok', results: [{ source: 'https://a.test' }] });

    // Jina empty AssertionFailureError -> ok with empty results
    const jina = createJinaWebSearchBackend('k', {
      fetch: async () => Response.json({ code: 422, name: 'AssertionFailureError', message: 'No search results available' }, { status: 422 }),
    });
    expect(await jina.search({ query: 'nothing' })).toEqual({ type: 'ok', results: [] });

    // Microsoft Web IQ search & browse 202 cold crawl
    const webIq = createMicrosoftWebIqWebSearchBackend('k', {
      fetch: async input => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/search/web')) {
          return Response.json({ webResults: [{ url: 'https://ms.test', title: 'MS', content: 'passage' }] });
        }
        return new Response(null, { status: 202 });
      },
    });
    expect(await webIq.search({ query: 'hi', allowedDomains: ['ms.test'] })).toMatchObject({
      type: 'ok',
      results: [{ source: 'https://ms.test' }],
    });
    expect(await webIq.fetchPage({ urls: ['https://ms.test/page'] })).toEqual({
      type: 'ok',
      pages: [],
      failures: [{ url: 'https://ms.test/page', errorCode: 'unavailable', message: 'live crawl pending' }],
    });
  });
});
