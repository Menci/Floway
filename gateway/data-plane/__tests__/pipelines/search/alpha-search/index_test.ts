import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { servePipelineHttp } from '../../../../src/hosts/http.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUser,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import {
  createSearchSession,
  type resolveConfiguredWebSearchBackend,
  type WebSearchBackend,
  type WebSearchBackendRequest,
} from '@floway-dev/gateway-web-search/testing';
import {
  createHostScope,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import {
  operationOk,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const mockResolveConfigured = vi.hoisted(() => vi.fn<typeof resolveConfiguredWebSearchBackend>());
vi.mock('@floway-dev/gateway-web-search', async importOriginal => {
  const actual = await importOriginal<typeof import('@floway-dev/gateway-web-search')>();
  return {
    ...actual,
    createLocalWebSearchService: (options: Parameters<typeof actual.createLocalWebSearchService>[0]) => {
      const service = actual.createLocalWebSearchService(options);
      let backendPromise: Promise<ReturnType<typeof resolveConfiguredWebSearchBackend>> | null = null;
      const resolveBackend = (): Promise<ReturnType<typeof resolveConfiguredWebSearchBackend>> => {
        if (backendPromise !== null) return backendPromise;
        backendPromise = service.loadConfig().then(mockResolveConfigured, error => {
          backendPromise = null;
          throw error;
        });
        return backendPromise;
      };
      return {
        ...service,
        resolveBackend,
        createSession: (sessionOpts: Parameters<typeof service.createSession>[0]) => createSearchSession({
          ...sessionOpts,
          getBackend: resolveBackend,
          repo: options.repo,
        }),
      };
    },
  };
});

const LOCAL_CONFIG: WebSearchConfig = {
  backend: 'tavily',
  tavily: { apiKey: 'test-tavily-key' },
  microsoftWebIq: { apiKey: '' },
  jina: { apiKey: '' },
  passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
};

const PASSTHROUGH_CONFIG: WebSearchConfig = {
  ...LOCAL_CONFIG,
  passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_alpha', model: 'gpt-search' },
};

const makeSearchUpstream = (id = 'up_alpha'): UpstreamRecord => ({
  id,
  kind: 'custom',
  name: 'Alpha Search',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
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

const seedSearchModel = async (
  env: ReturnType<typeof createTestPipelineEnv>,
  modelId = 'gpt-search',
  upstreamId = 'up_alpha',
): Promise<void> => {
  await saveUpstreamForTest(env.repo.upstreams, makeSearchUpstream(upstreamId));
  const stored = (await env.repo.upstreams.getById(upstreamId))!;
  await env.repo.upstreams.publishModelsRefresh({
    id: upstreamId,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: [{
      source: 'manual',
      model: makeTestUpstreamModel({
        id: modelId,
        upstreamModelId: modelId,
        kind: 'generation',
        endpoints: { openaiResponses: {} },
      }),
    }],
  });
};

const createStubBackend = (searchCalls: WebSearchBackendRequest[] = []): WebSearchBackend => ({
  search: async request => {
    searchCalls.push(request);
    return {
      type: 'ok',
      results: [{
        url: 'https://example.com/doc',
        title: 'Example Doc',
        content: [{ type: 'text', text: 'Snippet body' }],
      }],
    };
  },
  searchImages: async () => ({ type: 'ok', images: [] }),
  fetchPage: async request => ({
    type: 'ok',
    pages: request.urls.map(url => ({
      url,
      title: 'Fetched Page',
      content: `content of ${url}`,
      truncated: false,
      fullContentBytes: 18,
    })),
    failures: [],
  }),
});

const mountAlphaSearchApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  bg: Promise<unknown>[],
  apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 }),
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    c.set('clientSettings', env.services.auth.clientSettings);
    await next();
  });
  app.post('/alpha/search', c => servePipelineHttp(c, getCompiledDataPlane().httpRoutes.alphaSearch));
  return app;
};

beforeEach(() => {
  mockResolveConfigured.mockReset();
});

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('pipelines/search/alpha-search', () => {
  it('executes local mode via services.localWebSearch, preserves Zod/unsupported/empty-command contracts, and bills zero model usage', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await env.repo.webSearchConfig.save(LOCAL_CONFIG);
    const searchCalls: WebSearchBackendRequest[] = [];
    mockResolveConfigured.mockReturnValue({
      type: 'enabled',
      backend: 'tavily',
      impl: createStubBackend(searchCalls),
    });
    const app = mountAlphaSearchApp(env, bg);

    await withUpstreamHandlers({}, async () => {
      // 1. Standard local search with response_length & domain intersection.
      const okRes = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: { filters: { allowed_domains: ['example.com', 'other.com'] } },
          commands: {
            search_query: [{ q: 'floway pipeline', domains: ['example.com', 'blocked.com'], recency: 7 }],
            response_length: 'short',
          },
        }),
      });
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json() as { encrypted_output: null; output: string };
      expect(okJson.encrypted_output).toBeNull();
      expect(okJson.output).toContain('Search results for "floway pipeline"');
      expect(okJson.output).toContain('Example Doc');
      expect(searchCalls[0]).toMatchObject({
        query: 'floway pipeline',
        maxResults: 10,
        allowedDomains: ['example.com'],
        recencyDays: 7,
      });

      // 2. Unsupported local feature returns 200 with error message in output.
      const unsupportedRes = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands: { click: [{ ref_id: 'turn0' }] } }),
      });
      expect(unsupportedRes.status).toBe(200);
      expect(await unsupportedRes.json()).toEqual({
        encrypted_output: null,
        output: 'The configured web search backend does not implement OpenAI search feature `commands.click`.',
      });

      // 3. Empty commands returns exact guidance output.
      const emptyRes = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands: {} }),
      });
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.json()).toEqual({
        encrypted_output: null,
        output: 'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
      });

      // 4. Invalid JSON and Zod payloads return 400 in OpenAI invalid_request_error envelope.
      const badJson = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      expect(badJson.status).toBe(400);
      expect(await badJson.json()).toEqual({
        error: {
          message: 'Malformed JSON in request body',
          type: 'invalid_request_error',
        },
      });

      const badZod = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { search_context_size: 'gigantic' } }),
      });
      expect(badZod.status).toBe(400);
      expect(await badZod.json()).toEqual({
        error: {
          message: expect.any(String),
          type: 'invalid_request_error',
        },
      });
    });

    await Promise.all(bg);
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect(await env.repo.performance.listAll()).toHaveLength(0);
    expect(await env.repo.webSearchUsage.listAll()).toHaveLength(1);
  });

  it('routes passthrough HTTP and sub-request entries non-billably, forwarding x-codex-turn-metadata and enforcing 404 on missing grants', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedSearchModel(env);
    await env.repo.webSearchConfig.save(PASSTHROUGH_CONFIG);

    let capturedHeaders: HttpHeaders | undefined;
    let capturedPayload: OpenAIAlphaSearchPayload | undefined;
    const app = mountAlphaSearchApp(env, bg);

    await withUpstreamHandlers({
      custom: {
        alphaSearch: async req => {
          capturedHeaders = req['inbound.http.headers'];
          capturedPayload = req.payload;
          return {
            'outbound.dialStartedAt': performance.now(),
            response: operationOk(
              {
                status: 200,
                headers: [
                  ['content-type', 'application/json'],
                  ['x-codex-trace', 'alpha-1'],
                  ['content-encoding', 'gzip'],
                  ['set-cookie', 'session=drop-me'],
                ],
              },
              {
                kind: 'json',
                value: { encrypted_output: 'opaque', output: 'passthrough result' },
              },
            ),
          };
        },
      },
    }, async () => {
      const res = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-codex-turn-metadata': '{"turn":1}',
          'x-unrelated-header': 'ignore-me',
        },
        body: JSON.stringify({
          id: 'sess-1',
          model: 'caller-model',
          commands: { search_query: [{ q: 'Floway' }] },
        }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('x-codex-trace')).toBe('alpha-1');
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await res.json()).toEqual({ encrypted_output: 'opaque', output: 'passthrough result' });

      expect(capturedHeaders).toEqual([['x-codex-turn-metadata', '{"turn":1}']]);
      expect(capturedPayload).toEqual({ id: 'sess-1', commands: { search_query: [{ q: 'Floway' }] } });
      expect('model' in capturedPayload!).toBe(false);

      // Excluded upstream via apiKey.upstreamIds returns 404 Search model not found.
      const restrictedApp = mountAlphaSearchApp(
        env,
        bg,
        makeTestApiKey({ upstreamIds: [], dumpRetentionSeconds: null }),
      );
      const deniedRes = await restrictedApp.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands: { search_query: [{ q: 'Floway' }] } }),
      });
      expect(deniedRes.status).toBe(404);
      expect(await deniedRes.json()).toEqual({ error: { message: 'Search model not found.', type: 'invalid_request_error' } });

      // Sub-request entry runs cleanly with zero model usage rows.
      const subBg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const call = host.run(getCompiledDataPlane().subRequests.alphaSearch, {
        'inbound.http.headers': [],
        payload: { id: 'sub-1', commands: { search_query: [{ q: 'hosted' }] } },
      }, env.services.subRequestServices());
      const subRes = await call;
      host.cancel(call);
      host.close();

      await Promise.all([...bg, ...subBg]);
      expect(subRes.response.ok).toBe(true);
      expect(await env.repo.usage.listAll()).toHaveLength(0);
      expect(await env.repo.performance.listAll()).toHaveLength(0);
    });

    // Unhandled local panic returns HTTP 500 with the OpenAI internal error envelope.
    const panicRes = await withUpstreamHandlers({
      custom: {
        alphaSearch: async () => {
          throw new Error('alpha search panic');
        },
      },
    }, () => app.request('http://localhost/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commands: { search_query: [{ q: 'Floway' }] } }),
    }));
    expect(panicRes.status).toBe(500);
    expect(await panicRes.json()).toMatchObject({
      error: {
        type: 'internal_error',
        message: 'alpha search panic',
        provider_specific_fields: {
          name: 'Error',
        },
      },
    });
    await Promise.all(bg);
  });

  it('forwards outbound.dialStartedAt on alphaSearchSubRequestEntry while consuming it cleanly in alphaSearchEntry', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    await seedSearchModel(env);
    await env.repo.webSearchConfig.save(PASSTHROUGH_CONFIG);
    const app = mountAlphaSearchApp(env, bg);

    const dialStartedAt = 12_345.5;
    await withUpstreamHandlers({
      custom: {
        alphaSearch: async () => ({
          'outbound.dialStartedAt': dialStartedAt,
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json'], ['x-codex-trace', 'dial-ok']] },
            { kind: 'json', value: { encrypted_output: null, output: 'dial timing ok' } },
          ),
        }),
      },
    }, async () => {
      // Sub-request entry preserves optional outbound.dialStartedAt as a transport fact.
      const subBg: Promise<unknown>[] = [];
      const subHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const subCall = subHost.run(getCompiledDataPlane().subRequests.alphaSearch, {
        'inbound.http.headers': [],
        payload: { id: 'sub-dial', commands: { search_query: [{ q: 'dial timing' }] } },
      }, env.services.subRequestServices());
      const subRes = await subCall;
      subHost.cancel(subCall);
      subHost.close();
      await Promise.all(subBg);

      expect(subRes.response.ok).toBe(true);
      expect(subRes['outbound.dialStartedAt']).toBe(dialStartedAt);

      // Compiled HTTP entry consumes outbound.dialStartedAt at route-search without leaking it.
      const entryBg: Promise<unknown>[] = [];
      const entryHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { entryBg.push(p); } });
      const entryCall = entryHost.run(getCompiledDataPlane().httpRoutes.alphaSearch.entry, {
        'inbound.http.url': 'http://localhost/alpha/search',
        'inbound.http.method': 'POST',
        'inbound.http.headers': [['content-type', 'application/json']],
        'inbound.http.body': {
          kind: 'json',
          value: { commands: { search_query: [{ q: 'dial timing' }] } },
        },
      }, env.services);
      const entryRes = await entryCall;
      entryHost.cancel(entryCall);
      entryHost.close();
      await Promise.all(entryBg);

      expect(Object.keys(entryRes)).toEqual(['inbound.http.response']);
      expect('outbound.dialStartedAt' in entryRes).toBe(false);
      expect(entryRes['inbound.http.response'].head.status).toBe(200);

      // Full HTTP host renders the response cleanly without leaking the internal transport fact.
      const httpRes = await app.request('http://localhost/alpha/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands: { search_query: [{ q: 'dial timing' }] } }),
      });
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers.get('x-codex-trace')).toBe('dial-ok');
      expect(httpRes.headers.get('outbound.http.dialstartedat')).toBeNull();
      expect(await httpRes.json()).toEqual({ encrypted_output: null, output: 'dial timing ok' });
    });

    // Omitting outbound.dialStartedAt leaves it undefined on alphaSearchSubRequestEntry.
    await withUpstreamHandlers({
      custom: {
        alphaSearch: async () => ({
          response: operationOk(
            { status: 200, headers: [['content-type', 'application/json']] },
            { kind: 'json', value: { encrypted_output: null, output: 'no dial timestamp' } },
          ),
        }),
      },
    }, async () => {
      const subBg: Promise<unknown>[] = [];
      const subHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
      const subCall = subHost.run(getCompiledDataPlane().subRequests.alphaSearch, {
        'inbound.http.headers': [],
        payload: { id: 'sub-no-dial', commands: { search_query: [{ q: 'no dial' }] } },
      }, env.services.subRequestServices());
      const subRes = await subCall;
      subHost.cancel(subCall);
      subHost.close();
      await Promise.all(subBg);

      expect(subRes.response.ok).toBe(true);
      expect(subRes['outbound.dialStartedAt']).toBeUndefined();
    });

    await Promise.all(bg);
  });
});
