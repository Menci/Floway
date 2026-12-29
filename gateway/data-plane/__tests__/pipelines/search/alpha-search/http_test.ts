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

const postLocal = async (body: unknown) => {
  const { apiKey, repo } = await setupAppTest({ webSearchConfig: TAVILY_CONFIG });
  const calls: unknown[] = [];
  const response = await withMockedFetch(async request => {
    const payload = await request.json() as { urls?: string[] };
    calls.push(payload);
    if (request.url === 'https://api.tavily.com/extract') {
      return Response.json({ results: payload.urls?.map(url => ({ url, raw_content: `body of ${url}` })) });
    }
    if (request.url !== 'https://api.tavily.com/search') throw new Error(`Unexpected request ${request.url}`);
    return Response.json({ results: [{ title: 'Example A', url: 'https://example.com/a', content: 'snippet A' }] });
  }, async () => await postSearch(apiKey.key, body));
  expect(response.status).toBe(200);
  await flushBackground();
  expect(await repo.usage.listAll()).toEqual([]);
  expect(await repo.performance.listAll()).toEqual([]);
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
      await withMockedFetch(() => { throw new Error('Unexpected search'); }, async () => {
        for (const invalid of ['{bad', { settings: { search_context_size: 'gigantic' } }, '{"settings":{"image_settings":{"max_results":-1.0}}}']) {
          const response = await postSearch(apiKey.key, invalid);
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({ error: { type: 'invalid_request_error', message: expect.any(String) } });
        }
        for (const [commands, detail] of [
          [{}, 'search_query'],
          [{ search_query: [{ q: 'valid' }], image_query: [{ q: 'photo' }] }, 'commands.image_query'],
          [{ open: [{ ref_id: 'https://example.com', lineno: 2 }] }, 'commands.open[0].lineno'],
        ] as const) {
          const response = await postSearch(apiKey.key, { commands });
          expect(response.status).toBe(200);
          const { output } = await response.json() as SearchResponseBody;
          expect(output).toContain(detail);
        }
      });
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
          image_query: null,
        },
      });
      expect(body.encrypted_output).toBeNull();
      expect(body.output).toMatch(/first.*snippet A.*second.*snippet A.*body of .*\[body\]/s);
      expect(calls).toHaveLength(3);
      expect(calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ urls: [url] }),
        expect.objectContaining({ query: 'first', max_results: 10, include_domains: ['example.com'], time_range: 'week' }),
        expect.objectContaining({ query: 'second' }),
      ]));
      expect(usage).toEqual(expect.arrayContaining([
        expect.objectContaining({ backend: 'tavily', keyId, action: 'search', requests: 2 }),
        expect.objectContaining({ backend: 'tavily', keyId, action: 'fetch_page', requests: 1 }),
      ]));
    });

    it('skips queries for an empty allow-list while applying exclusions to explicit pages', async () => {
      const url = 'https://example.com/doc';
      const { body, calls, usage } = await postLocal({
        settings: { filters: { allowed_domains: [], blocked_domains: ['blocked.test'] } },
        commands: {
          search_query: [{ q: 'docs' }],
          open: [{ ref_id: url }, { ref_id: 'https://blocked.test/' }],
          find: [{ ref_id: url, pattern: 'body' }],
        },
      });
      expect(calls).toMatchObject([{ urls: [url] }]);
      expect(usage).toMatchObject([{ action: 'fetch_page', requests: 1 }]);
      expect(body.output).toMatch(/docs.*\(no results\).*body of .*Blocked by tool filters.*\[body\]/s);
    });

    it('uses the search index and never dials or charges live-only extraction in cached mode', async () => {
      const url = 'https://example.com/';
      const { body, calls, usage } = await postLocal({
        settings: { external_web_access: false, type: 'web_search_preview' },
        commands: { search_query: [{ q: 'docs' }], open: [{ ref_id: url }], find: [{ ref_id: url, pattern: 'x' }] },
      });
      expect(calls).toMatchObject([{ query: 'docs', max_age_hours: -1 }]);
      expect(usage).toMatchObject([{ action: 'search', requests: 1 }]);
      expect(body.output).toContain('snippet A');
      expect(body.output).toContain(url);
    });

    it('keeps filtered and malformed commands in place without dialing the backend', async () => {
      const { body, calls, usage } = await postLocal({
        settings: { filters: { allowed_domains: ['example.com'], blocked_domains: ['sub.example.com'] } },
        commands: {
          search_query: [{ q: 'react', domains: ['other.com'] }],
          open: [{ ref_id: 'https://sub.example.com/' }],
          find: false,
        },
      });
      expect(body.output).toMatch(/react.*sub\.example\.com.*find.*boolean/s);
      expect(calls).toEqual([]);
      expect(usage).toEqual([]);
    });

    it('accepts an integer-valued JSON decimal for settings.image_settings.max_results', async () => {
      const { calls } = await postLocal('{"settings":{"image_settings":{"max_results":2.0}},"commands":{"search_query":[{"q":"react"}]}}');
      expect(calls).toMatchObject([{ query: 'react' }]);
    });
  });
});
