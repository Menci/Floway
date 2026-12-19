import { test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { fetchCustomModels } from '../src/fetch-models.ts';
import { directFetcher } from '@floway-dev/http';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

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
