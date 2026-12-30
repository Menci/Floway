import { describe, expect, it } from 'vitest';

import { app as gatewayApp, buildMockUpstreamRecord, flushBackground, setupAppTest, warmModelsForTest } from '../../../test-utils/app.ts';
import { withUpstreamHandlers } from '../../common/test-fixtures.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import { withMockedFetch } from '@floway-dev/test-utils';

const TAVILY_CONFIG: WebSearchConfig = {
  ...DEFAULT_WEB_SEARCH_CONFIG,
  backend: 'tavily',
  tavily: { apiKey: 'test-key' },
};

const PASSTHROUGH_CONFIG: WebSearchConfig = {
  ...TAVILY_CONFIG,
  passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_alpha', model: 'gpt-search' },
};

const searchUpstream = () => buildMockUpstreamRecord({
  id: 'up_alpha',
  name: 'Alpha Search',
  config: {
    baseUrl: 'https://search.example.com',
    apiKey: 'search-secret',
    endpoints: { openaiResponses: {} },
    modelsFetch: { enabled: false },
  },
});

const searchManualModels = (modelIds: readonly string[]) =>
  modelIds.map(upstreamModelId => ({ upstreamModelId, kind: 'generation' as const, endpoints: { openaiResponses: {} } }));

const setupPassthrough = async () => {
  const { apiKey, repo } = await setupAppTest({ upstream: null, webSearchConfig: PASSTHROUGH_CONFIG });
  await saveUpstreamForTest(repo.upstreams, searchUpstream(), { manualModels: searchManualModels(['gpt-search']) });
  await warmModelsForTest();
  return { apiKey, repo };
};

const SEARCH_PATHS = [
  '/alpha/search',
  '/v1/alpha/search',
] as const;
const SEARCH_PATH = SEARCH_PATHS[0];

const postSearch = (
  apiKey: string,
  body: unknown,
  path: (typeof SEARCH_PATHS)[number] = SEARCH_PATH,
) =>
  gatewayApp.request(path, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
  });

interface SearchResponseBody {
  encrypted_output: string | null;
  output: string;
}

const postLocal = async (
  body: unknown,
  webSearchConfig = TAVILY_CONFIG,
  searchResult: unknown = { results: [{ title: 'Example A', url: 'https://example.com/a', content: 'snippet A' }] },
) => {
  const { apiKey, repo } = await setupAppTest({ webSearchConfig });
  const requests: Request[] = [];
  const response = await withMockedFetch(async request => {
    requests.push(request);
    if (request.url === 'https://api.tavily.com/extract') {
      const payload = await request.clone().json() as { urls?: string[] };
      return Response.json({ results: payload.urls?.map(url => ({ url, raw_content: `body of ${url}` })) });
    }
    return Response.json(searchResult);
  }, async () => await postSearch(apiKey.key, body));
  expect(response.status).toBe(200);
  await flushBackground();
  expect(await repo.usage.listAll()).toEqual([]);
  expect(await repo.performance.listAll()).toEqual([]);
  const calls = await Promise.all(requests.map(async request => ({
    url: request.url, method: request.method, headers: Object.fromEntries(request.headers),
    body: request.body === null ? null : await request.json(),
  })));
  return { body: await response.json() as SearchResponseBody, calls, usage: await repo.webSearchUsage.listAll(), keyId: apiKey.id };
};

describe('/alpha/search data plane', () => {
  describe('passthrough model availability', () => {
    // Each reason is a distinct production branch; the two mount paths share
    // one handler, so the rows alternate between them.
    it.each([
      { reason: 'missing-model', path: SEARCH_PATHS[0] },
      { reason: 'denied-model', path: SEARCH_PATHS[1] },
      { reason: 'excluded-upstream', path: SEARCH_PATHS[0] },
    ] as const)('returns the same missing-model response for $reason at $path', async ({ path, reason }) => {
      const { apiKey, repo } = await setupPassthrough();
      const request = { model: 'caller-context', commands: { search_query: [{ q: 'Floway' }] } };
      let upstreamCalls = 0;
      await withMockedFetch(
        async request => {
          expect(request.url).toBe('https://search.example.com/alpha/search');
          upstreamCalls++;
          return Response.json({ encrypted_output: null, output: 'allowed' });
        },
        async () => {
          const allowed = await postSearch(apiKey.key, request, path);
          expect(allowed.status).toBe(200);
          expect(await allowed.json()).toEqual({ encrypted_output: null, output: 'allowed' });
          expect(upstreamCalls).toBe(1);
          upstreamCalls = 0;
          if (reason === 'missing-model') {
            await saveUpstreamForTest(repo.upstreams, searchUpstream(), { manualModels: searchManualModels(['another-model']) });
            await warmModelsForTest();
          } else if (reason === 'denied-model') {
            await repo.accessRecords.save({
              principal: { kind: 'user', id: apiKey.userId },
              scope: { kind: 'upstreamModel', upstreamId: 'up_alpha', model: { kind: 'exact', value: 'gpt-search' } },
              sortOrder: 0,
              values: { 'Model.Use': false },
            });
          } else {
            await repo.apiKeys.save({ ...apiKey, upstreamIds: [] });
          }
          const response = await postSearch(apiKey.key, request, path);
          expect(response.status).toBe(404);
          expect(await response.json()).toEqual({ error: { message: 'Search model not found.', type: 'invalid_request_error' } });
          expect(upstreamCalls).toBe(0);
        },
      );
    });
  });

  describe('command execution', () => {
    it('raw-passthrough mode dispatches to the selected custom upstream and preserves its response', async () => {
      const { apiKey } = await setupPassthrough();
      const upstreamPayload = {
        encrypted_output: 'opaque',
        output: 'upstream output',
        results: [{ type: 'text_result', ref_id: 'turn0search0', url: 'https://example.com', title: 'Example', snippet: 'Snippet' }],
      };
      const immutableUpstreamResponse = await fetch(`data:application/json,${encodeURIComponent(JSON.stringify(upstreamPayload))}`);
      let upstreamBody: Record<string, unknown> | undefined;
      await withMockedFetch(
        async request => {
          if (request.url === 'https://search.example.com/alpha/search') {
            upstreamBody = await request.json() as Record<string, unknown>;
            return immutableUpstreamResponse;
          }
          throw new Error(`Unhandled fetch ${request.url}`);
        },
        async () => {
          const response = await postSearch(apiKey.key, {
            id: 'session-search',
            model: 'caller-model',
            commands: { search_query: [{ q: 'Floway' }], image_query: null },
          });
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual(upstreamPayload);
        },
      );
      expect(upstreamBody).toMatchObject({
        id: 'session-search',
        model: 'gpt-search',
        commands: { search_query: [{ q: 'Floway' }], image_query: null },
      });
    });

    it('preserves the upstream error when the Alpha handler throws', async () => {
      const { apiKey } = await setupPassthrough();
      const response = await withUpstreamHandlers({
        custom: { alphaSearch: async () => { throw new Error('alpha search panic'); } },
      }, async () => await postSearch(apiKey.key, { commands: { search_query: [{ q: 'Floway' }] } }));
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        error: { type: 'internal_error', message: 'alpha search panic', provider_specific_fields: { name: 'Error' } },
      });
    });

    it('preserves parse failures and local diagnostics without backend work', async () => {
      const { apiKey, repo } = await setupAppTest({ webSearchConfig: TAVILY_CONFIG });
      const calls: string[] = [];
      await withMockedFetch(request => {
        calls.push(request.url);
        throw new Error('Unexpected search');
      }, async () => {
        for (const invalid of ['{bad', { settings: { search_context_size: 'gigantic' } }, '{"settings":{"image_settings":{"max_results":-1.0}}}']) {
          const response = await postSearch(apiKey.key, invalid);
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error', message: expect.any(String) } });
        }
        for (const [commands, detail] of [
          [{}, 'search_query'],
          [{ search_query: [{ q: 'valid' }], image_query: [{ q: 'photo', future: true }] }, 'commands.image_query[0].future'],
          [{ image_query: [] }, 'image_query'],
          [{ image_query: false }, 'image_query'],
          [{ image_query: [{ q: '' }] }, '"q"'],
          [{ open: [{ ref_id: 'https://example.com', lineno: 2 }] }, 'commands.open[0].lineno'],
        ] as const) {
          const response = await postSearch(apiKey.key, { commands });
          expect(response.status).toBe(200);
          const { output } = await response.json() as SearchResponseBody;
          expect(output).toContain(detail);
        }
      });
      expect(calls).toEqual([]);
      expect(await repo.webSearchUsage.listAll()).toEqual([]);
    });

    it('orders mixed commands and bills the caller once for a shared page', async () => {
      const url = 'https://example.com/doc';
      const { body, calls, usage, keyId } = await postLocal({
        settings: { filters: { allowed_domains: ['example.com', 'other.com'] } },
        commands: {
          find: [{ ref_id: url, pattern: 'body' }],
          open: [{ ref_id: url }],
          search_query: [{ q: 'first', domains: ['example.com', 'blocked.com'], recency: 7 }, { q: 'second' }],
          response_length: 'short',
          image_query: [{ q: 'photo', domains: ['example.com'] }],
        },
      });
      expect(body.encrypted_output).toBeNull();
      expect(body.output).toMatch(/first.*snippet A.*second.*snippet A.*photo.*body of .*\[body\]/s);
      expect(calls).toHaveLength(4);
      expect(calls.map(call => call.body)).toEqual(expect.arrayContaining([
        expect.objectContaining({ urls: [url] }),
        expect.objectContaining({ query: 'first', max_results: 10, include_domains: ['example.com'], time_range: 'week' }),
        expect.objectContaining({ query: 'second' }),
        expect.objectContaining({ query: 'photo', include_images: true, include_domains: ['example.com'] }),
      ]));
      expect(calls.map(call => call.url).toSorted()).toEqual([
        'https://api.tavily.com/extract', 'https://api.tavily.com/search', 'https://api.tavily.com/search', 'https://api.tavily.com/search',
      ]);
      expect(usage).toEqual(expect.arrayContaining([
        expect.objectContaining({ backend: 'tavily', keyId, action: 'search', requests: 3 }),
        expect.objectContaining({ backend: 'tavily', keyId, action: 'fetch_page', requests: 1 }),
      ]));
    });

    it('uses the search index and never dials or charges live-only extraction in cached mode', async () => {
      const url = 'https://example.com/';
      const { body, calls, usage } = await postLocal({
        settings: { external_web_access: false, type: 'web_search_preview' },
        commands: { search_query: [{ q: 'docs' }], open: [{ ref_id: url }], find: [{ ref_id: url, pattern: 'x' }] },
      });
      expect(calls).toMatchObject([{ url: 'https://api.tavily.com/search', body: { query: 'docs', max_age_hours: -1 } }]);
      expect(usage).toMatchObject([{ action: 'search', requests: 1 }]);
      expect(body.output).toContain('snippet A');
      expect(body.output).toContain(url);
    });

    it('skips both text and image queries when the tool allowlist is empty', async () => {
      const { body, calls, usage } = await postLocal({
        settings: { filters: { allowed_domains: [] } },
        commands: { search_query: [{ q: 'docs' }], image_query: [{ q: 'photo' }] },
      });
      expect(body.output).toMatch(/docs.*no results.*photo.*no results/s);
      expect(calls).toEqual([]);
      expect(usage).toEqual([]);
    });

    it('keeps filtered and malformed commands in place without dialing the backend', async () => {
      const { body, calls, usage } = await postLocal({
        settings: { filters: { allowed_domains: ['example.com'], blocked_domains: ['sub.example.com'] } },
        commands: {
          search_query: [{ q: 'react', domains: ['other.com'] }],
          image_query: [{ q: 'diagram', domains: ['other.com'] }],
          open: [{ ref_id: 'https://sub.example.com/' }],
          find: false,
        },
      });
      expect(body.output).toMatch(/react.*diagram.*sub\.example\.com.*find.*boolean/s);
      expect(calls).toEqual([]);
      expect(usage).toEqual([]);
    });

    it.each(['search_query', 'image_query'])('applies the same optional query hints for %s', async field => {
      const { calls, usage } = await postLocal({
        settings: { filters: { allowed_domains: ['example.com'] } },
        commands: {
          [field]: [
            { q: 'empty', domains: [] },
            { q: 'scalar', domains: 'other.test', recency: -1 },
            { q: 'mixed', domains: ['city.example.com', 1], recency: 1.5 },
          ],
        },
      });
      expect(calls).toHaveLength(3);
      expect(calls.map(call => call.body)).toEqual(expect.arrayContaining([
        expect.objectContaining({ query: 'empty', include_domains: ['example.com'] }),
        expect.objectContaining({ query: 'scalar', include_domains: ['example.com'] }),
        expect.objectContaining({ query: 'mixed', include_domains: ['city.example.com'] }),
      ]));
      for (const call of calls) expect(call.body).not.toHaveProperty('time_range');
      expect(usage).toMatchObject([{ action: 'search', requests: 3 }]);
    });

    // https://docs.tavily.com/documentation/api-reference/endpoint/search
    it('sends distinct text and image requests with integer-valued JSON decimals and bills each once', async () => {
      const { body, calls, usage, keyId } = await postLocal(`{
        "settings": {
          "image_settings": {"max_results": 2.0, "caption": true}, "external_web_access": false,
          "filters": {"allowed_domains": ["example.com"], "blocked_domains": ["bad.example.com"]}
        },
        "commands": {
          "image_query": [{"q": "night view", "domains": ["city.example.com", "other.test"], "recency": 1.0}],
          "search_query": [{"q": "guide", "recency": 7.0}], "response_length": "short"
        }
      }`, TAVILY_CONFIG, {
        results: [{
          title: 'Travel', url: 'https://city.example.com/article', content: 'Travel tips',
          images: [{ url: 'https://city.example.com/one.jpg', description: 'Sunset' }],
        }],
        images: ['https://city.example.com/two.jpg', 'https://city.example.com/extra.jpg'],
      });
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call).toMatchObject({
          url: 'https://api.tavily.com/search', method: 'POST',
          headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
        });
      }
      const common = { exclude_domains: ['bad.example.com'], max_age_hours: -1 };
      expect(calls.map(call => call.body)).toEqual(expect.arrayContaining([
        { ...common, query: 'guide', max_results: 10, time_range: 'week', include_domains: ['example.com'] },
        {
          ...common, query: 'night view', max_results: 2, time_range: 'day', include_domains: ['city.example.com'],
          include_images: true, include_image_descriptions: true,
        },
      ]));
      expect(body.output).toMatch(/guide.*Travel tips.*night view.*one\.jpg.*two\.jpg/s);
      expect(body.output).toContain('Sunset');
      expect(body.output).not.toContain('extra.jpg');
      expect(usage).toMatchObject([{ backend: 'tavily', keyId, action: 'search', requests: 2 }]);
    });

    it.each([
      // https://github.com/jina-ai/reader/blob/a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974/src/api/searcher.ts#L104-L125
      {
        backend: 'jina',
        request: {
          url: 'https://s.jina.ai/?q=red+%26+blue&count=20&type=images&gl=jp', method: 'GET', body: null,
          headers: {
            authorization: 'Bearer jina-test', accept: 'application/json', 'x-max-tokens': '500',
            'x-site': 'gallery.example.com', 'x-respond-with': 'no-content',
          },
        },
        result: {
          code: 200, data: [
            { imageUrl: 'https://gallery.example.com/photo.jpg', url: 'https://gallery.example.com/post', description: 'Unrequested caption' },
            { imageUrl: 'https://private.gallery.example.com/blocked.jpg' },
          ],
        },
      },
      // https://learn.microsoft.com/en-us/web-iq/reference/image-search
      {
        backend: 'microsoft-web-iq',
        request: {
          url: 'https://api.microsoft.ai/v3/search/images', method: 'POST',
          headers: { 'x-apikey': 'web-iq-test', 'content-type': 'application/json' },
          body: { query: 'red & blue', maxResults: 30, region: 'JP' },
        },
        result: {
          imageResults: [
            {
              url: 'https://relay.test/photo.jpg', clickUrl: 'https://relay.test/photo.jpg', domain: 'gallery.example.com',
              hostPageUrl: 'https://gallery.example.com/post', caption: 'Unrequested caption',
            },
            { url: 'https://gallery.example.com/blocked.jpg', hostPageUrl: 'https://outside.test/post' },
          ],
        },
      },
    ] as const)('sends one index-only image request within $backend limits and filters returned URLs', async ({ backend, request, result }) => {
      const { body, calls, usage, keyId } = await postLocal({
        settings: {
          external_web_access: 'indexed', user_location: { country: 'JP' }, image_settings: { caption: false },
          filters: { allowed_domains: ['example.com'], blocked_domains: ['private.gallery.example.com'] },
        },
        commands: { image_query: [{ q: 'red & blue', domains: ['gallery.example.com', 'other.test'], recency: 7 }], response_length: 'long' },
      }, {
        ...DEFAULT_WEB_SEARCH_CONFIG, backend, jina: { apiKey: 'jina-test' }, microsoftWebIq: { apiKey: 'web-iq-test' },
      }, result);
      expect(calls).toEqual([request]);
      expect(body.output).toContain('red & blue');
      expect(body.output).toContain('photo.jpg');
      expect(body.output).toContain('https://gallery.example.com/post');
      expect(body.output).not.toMatch(/blocked\.jpg|outside\.test|Unrequested caption/);
      expect(usage).toMatchObject([{ backend, keyId, action: 'search', requests: 1 }]);
    });

    it('does not dial or charge a zero image limit', async () => {
      const { calls, usage } = await postLocal({
        settings: { image_settings: { max_results: 0 } }, commands: { image_query: [{ q: 'photo' }] },
      });
      expect(calls).toEqual([]);
      expect(usage).toEqual([]);
    });
  });
});
