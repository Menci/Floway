import { expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { fetchCustomModels } from '../src/fetch-models.ts';
import { directFetcher } from '@floway-dev/http';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { UpstreamModelsUnavailableError } from '@floway-dev/upstream';

const upstreamRecord = () => ({
  id: 'up_custom',
  kind: 'custom' as const,
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  modelsCache: null,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'token',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
  },
  state: null,
});

test('fetchCustomModels reads superset fields from Floway-shaped upstreams', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  await withMockedFetch(
    () => jsonResponse({
      object: 'list',
      has_more: false,
      first_id: 'm-1',
      last_id: 'm-1',
      data: [
        {
          id: 'm-1',
          object: 'model',
          type: 'model',
          display_name: 'Model One',
          created: 1700000000,
          created_at: '2023-11-14T22:13:20Z',
          owned_by: 'me',
          limits: { max_output_tokens: 4096, max_context_window_tokens: 200000 },
          kind: 'generation',
          generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
          pricing: { entries: [{ rates: { input_tokens: '1', output_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25' } }] },
          opaqueBlobCompatibilityScope: { bindToUpstream: false, key: 'shared-model' },
        },
      ],
    }),
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      const model = result.data[0];
      assertEquals(model.kind, 'generation');
      assertEquals(model.generation, { modalities: { input: ['text', 'image'], output: ['text'] } });
      assertEquals(model.limits, { max_output_tokens: 4096, max_context_window_tokens: 200000 });
      assertEquals(model.pricing, { entries: [{ rates: { input_tokens: '1', output_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25' } }] });
      assertEquals(model.opaqueBlobCompatibilityScope, { bindToUpstream: false, key: 'shared-model' });
    },
  );
});

test('fetchCustomModels reads OpenCode Go token limits and prefers explicit Floway limits per field', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  config.baseUrl = 'https://opencode.ai/inference/go';
  await withMockedFetch(
    () => jsonResponse({
      data: [
        { id: 'hy4', limit: { context: 1048576, input: 983040, output: 65536 } },
        { id: 'glm-5.4', limit: { context: 1000000, output: 131072 } },
        { id: 'text-embedding-3-small', limit: { context: 8192, output: 0 } },
        { id: 'mixed', limits: { max_context_window_tokens: 128000 }, limit: { context: 1000000, output: 4096 } },
        { id: 'invalid', limit: { context: 'invalid', output: 'unknown' } },
      ],
    }),
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      assertEquals(result.data.map(model => model.limits), [
        { max_context_window_tokens: 1048576, max_prompt_tokens: 983040, max_output_tokens: 65536 },
        { max_context_window_tokens: 1000000, max_output_tokens: 131072 },
        { max_context_window_tokens: 8192, max_output_tokens: 0 },
        { max_context_window_tokens: 128000, max_output_tokens: 4096 },
        undefined,
      ]);
    },
  );
});

test('fetchCustomModels keeps models but omits one malformed pricing block', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  await withMockedFetch(
    () => jsonResponse({
      object: 'list', data: [
        { id: 'bad-pricing', pricing: { entries: [{ rates: { input_tokens: '-1' }, selector: { unknown: 'x' } }] } },
        { id: 'good-pricing', pricing: { entries: [{ rates: { input_tokens: '1' } }] } },
      ],
    }),
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      assertEquals(result.data.map(model => model.id), ['bad-pricing', 'good-pricing']);
      assertEquals(result.data[0].pricing, undefined);
      assertEquals(result.data[1].pricing, { entries: [{ rates: { input_tokens: '1' } }] });
    },
  );
});

test('fetchCustomModels follows Anthropic after_id pagination across pages and preserves endpoint query parameters', async () => {
  const record = upstreamRecord();
  record.config = {
    ...record.config,
    modelsFetch: { enabled: true, authStyle: 'x-api-key', endpoint: '/v1/models?limit=2' },
  } as typeof record.config;
  const { config } = assertCustomUpstreamRecord(record);
  const urls: string[] = [];

  await withMockedFetch(
    request => {
      urls.push(request.url);
      const afterId = new URL(request.url).searchParams.get('after_id');
      if (afterId === null) {
        return jsonResponse({
          data: [
            { type: 'model', id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
            { type: 'model', id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
          ],
          has_more: true,
          first_id: 'claude-opus-4-6',
          last_id: 'claude-sonnet-4-6',
        });
      }
      if (afterId === 'claude-sonnet-4-6') {
        return jsonResponse({
          data: [
            { type: 'model', id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' },
          ],
          has_more: false,
          first_id: 'claude-haiku-4-5',
          last_id: 'claude-haiku-4-5',
        });
      }
      throw new Error(`unexpected cursor ${afterId}`);
    },
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      expect(result.data.map(model => model.id)).toEqual([
        'claude-opus-4-6',
        'claude-sonnet-4-6',
        'claude-haiku-4-5',
      ]);
    },
  );

  expect(urls).toEqual([
    'https://custom.example.com/v1/models?limit=2',
    'https://custom.example.com/v1/models?limit=2&after_id=claude-sonnet-4-6',
  ]);
});

test('fetchCustomModels follows Anthropic after_id envelopes served over bearer auth', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  const urls: string[] = [];

  await withMockedFetch(
    request => {
      urls.push(request.url);
      return new URL(request.url).searchParams.get('after_id') === null
        ? jsonResponse({
            data: [{ type: 'model', id: 'claude-1' }],
            has_more: true,
            first_id: 'claude-1',
            last_id: 'claude-1',
          })
        : jsonResponse({
            data: [{ type: 'model', id: 'claude-2' }],
            has_more: false,
            first_id: 'claude-2',
            last_id: 'claude-2',
          });
    },
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      expect(result.data.map(model => model.id)).toEqual(['claude-1', 'claude-2']);
    },
  );

  expect(urls).toEqual([
    'https://custom.example.com/v1/models',
    'https://custom.example.com/v1/models?after_id=claude-1',
  ]);
});

test('fetchCustomModels follows OpenAI after pagination using last_id or trailing item id and deduplicates overlapping pages', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  const urls: string[] = [];

  await withMockedFetch(
    request => {
      urls.push(request.url);
      const after = new URL(request.url).searchParams.get('after');
      if (after === null) {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gpt-1' }, { id: 'gpt-2' }],
          has_more: true,
          last_id: 'gpt-2',
        });
      }
      if (after === 'gpt-2') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gpt-2' }, { id: 'gpt-3' }],
          has_more: true,
        });
      }
      if (after === 'gpt-3') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gpt-4' }],
          has_more: false,
        });
      }
      throw new Error(`unexpected cursor ${after}`);
    },
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      expect(result.data.map(model => model.id)).toEqual(['gpt-1', 'gpt-2', 'gpt-3', 'gpt-4']);
    },
  );

  expect(urls).toEqual([
    'https://custom.example.com/v1/models',
    'https://custom.example.com/v1/models?after=gpt-2',
    'https://custom.example.com/v1/models?after=gpt-3',
  ]);
});

test('fetchCustomModels stops cleanly when has_more is true on an empty page', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  let calls = 0;

  await withMockedFetch(
    request => {
      calls += 1;
      return new URL(request.url).searchParams.get('after') === null
        ? jsonResponse({ object: 'list', data: [{ id: 'm-1' }], has_more: true, last_id: 'm-1' })
        : jsonResponse({ object: 'list', data: [], has_more: true, last_id: 'm-1' });
    },
    async () => {
      const result = await fetchCustomModels(config, directFetcher);
      expect(result.data.map(model => model.id)).toEqual(['m-1']);
    },
  );

  expect(calls).toBe(2);
});

test('fetchCustomModels fails loudly when pagination repeats a cursor', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  let calls = 0;

  await withMockedFetch(
    () => {
      calls += 1;
      return jsonResponse({
        object: 'list',
        data: [{ id: 'm-1' }],
        has_more: true,
        last_id: 'm-1',
      });
    },
    async () => {
      await expect(fetchCustomModels(config, directFetcher)).rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
    },
  );

  expect(calls).toBe(2);
});

test('fetchCustomModels fails loudly when pagination exceeds the page limit', async () => {
  const { config } = assertCustomUpstreamRecord(upstreamRecord());
  let calls = 0;

  await withMockedFetch(
    () => {
      calls += 1;
      return jsonResponse({
        object: 'list',
        data: [{ id: `m-${calls}` }],
        has_more: true,
        last_id: `m-${calls}`,
      });
    },
    async () => {
      await expect(fetchCustomModels(config, directFetcher)).rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
    },
  );

  expect(calls).toBe(100);
});
