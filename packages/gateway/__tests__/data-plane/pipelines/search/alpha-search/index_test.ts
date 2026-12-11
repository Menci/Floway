import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { servePipelineHttp } from '../../../../../src/data-plane/hosts/http.ts';
import {
  createAlphaSearchEntry,
  createAlphaSearchSubRequestEntry,
} from '../../../../../src/data-plane/pipelines/search/alpha-search/index.ts';
import { resolveConfiguredWebSearchBackend } from '../../../../../src/data-plane/tools/web-search/backend.ts';
import type {
  WebSearchBackend,
  WebSearchBackendRequest,
  WebSearchConfig,
} from '../../../../../src/data-plane/tools/web-search/types.ts';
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
import {
  compose,
  createHostScope,
  defineTerminal,
  optional,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import {
  OPTIONAL_FLAG_IDS,
  operationOk,
  protocolOpSpaces,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type FlagDefaults,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamRegistration,
} from '@floway-dev/upstream';

vi.mock('../../../../../src/data-plane/tools/web-search/backend.ts');
const mockResolveConfigured = vi.mocked(resolveConfiguredWebSearchBackend);

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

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
  flagOverrides: {},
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
        kind: 'chat',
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
        source: 'https://example.com/doc',
        title: 'Example Doc',
        content: [{ type: 'text', text: 'Snippet body' }],
      }],
    };
  },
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

const createMockAlphaSearchRegistration = (
  handler: (input: {
    headers: HttpHeaders;
    payload: OpenAIAlphaSearchPayload;
  }) => OperationResponse<'alphaSearch'>,
): UpstreamRegistration => {
  const pipeline = compose({
    name: 'mock:alphaSearch',
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [defineTerminal({
      name: 'mock:alphaSearch',
      request: {
        'inbound.http.headers': required<HttpHeaders>(),
        payload: required<OpenAIAlphaSearchPayload>(),
      },
      response: {
        response: required<OperationResponse<'alphaSearch'>['response']>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      execute: async req => ({
        'outbound.http.dialStartedAt': performance.now(),
        ...handler({
          headers: req['inbound.http.headers'],
          payload: req.payload,
        }),
      }),
    })],
  });
  return {
    kind: 'custom',
    defaultFlags: EMPTY_FLAG_DEFAULTS,
    pipelines: { alphaSearch: pipeline },
    getModels: async () => [],
  };
};

const mountAlphaSearchApp = (
  env: ReturnType<typeof createTestPipelineEnv>,
  registrations: readonly UpstreamRegistration[],
  bg: Promise<unknown>[],
  apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 }),
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
  initGatewayRuntimeBindingsResolver(() => env.bindings);
  const alphaSearch = withUpstreamRegistrations(registrations, () => createAlphaSearchEntry());
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.post('/alpha/search', c => servePipelineHttp(c, alphaSearch));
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
    const app = mountAlphaSearchApp(env, [], bg);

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
    const registration = createMockAlphaSearchRegistration(({ headers, payload }) => {
      capturedHeaders = headers;
      capturedPayload = payload;
      return {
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
    });

    const app = mountAlphaSearchApp(env, [registration], bg);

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
      [registration],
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
    const subEntry = withUpstreamRegistrations([registration], () => createAlphaSearchSubRequestEntry());
    const subBg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { subBg.push(p); } });
    const call = host.run(subEntry, {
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

    // Unhandled upstream panic returns HTTP 502 with the OpenAI internal error envelope.
    const panicApp = mountAlphaSearchApp(env, [createMockAlphaSearchRegistration(() => {
      throw new Error('alpha search panic');
    })], bg);
    const panicRes = await panicApp.request('http://localhost/alpha/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commands: { search_query: [{ q: 'Floway' }] } }),
    });
    expect(panicRes.status).toBe(502);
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
});
