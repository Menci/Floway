import { expect, test } from 'vitest';

import { resolveUsagePricing, type StoredUpstream } from '../../src/backfill-usage-pricing/pricing.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModelConfig } from '@floway-dev/upstream';

const upstream = (
  kind: string,
  config: unknown,
  opts: {
    manualModels?: readonly UpstreamModelConfig[];
    modelsCacheRevision?: number | null;
    modelsCacheFetchedAt?: number | null;
    cachedModels?: readonly unknown[];
  } = {},
): StoredUpstream => ({
  id: `${kind}-1`,
  kind,
  configJson: JSON.stringify(config),
  manualModels: opts.manualModels ?? [],
  modelsCacheRevision: opts.modelsCacheRevision ?? null,
  modelsCacheFetchedAt: opts.modelsCacheFetchedAt ?? null,
  cachedModelJsons: (opts.cachedModels ?? []).map(entry => JSON.stringify(entry)),
});

test('custom fetched pricing requires a current catalog with unambiguous matching model id', () => {
  const pricing = { entries: [{ rates: { input_tokens: '0.02' } }] };
  const cache = {
    modelsCacheRevision: MODEL_CATALOG_REVISION,
    modelsCacheFetchedAt: Date.UTC(2026, 0, 1),
    cachedModels: [{ id: 'public', upstreamData: 'wire', pricing }],
  };
  const resolved = resolveUsagePricing(
    upstream('custom', {}, cache),
    'public',
    Date.UTC(2026, 0, 1, 1),
  );
  assertEquals(resolved.status, 'priced');
  assertEquals(resolveUsagePricing(
    upstream('custom', {}, cache),
    'different',
    Date.UTC(2026, 0, 1, 1),
  ).status, 'unavailable');
  assertEquals(resolveUsagePricing(
    upstream('custom', {}, {
      ...cache,
      cachedModels: [
        { id: 'public', upstreamData: 'wire-chat', pricing },
        { id: 'public', upstreamData: 'wire-embed', pricing },
      ],
    }),
    'public',
    Date.UTC(2026, 0, 1, 1),
  ).status, 'unavailable');
  assertEquals(resolveUsagePricing(
    upstream('custom', {}, cache),
    'public',
    Date.UTC(2026, 0, 3),
  ).status, 'unavailable');
});

test('custom disabled model fetching does not reuse cached pricing', () => {
  const resolved = resolveUsagePricing(
    upstream('custom', {
      modelsFetch: { enabled: false },
    }, {
      manualModels: [{ kind: 'generation', endpoints: { openaiResponses: {} }, upstreamModelId: 'wire', publicModelId: 'public' }],
      modelsCacheRevision: MODEL_CATALOG_REVISION,
      modelsCacheFetchedAt: Date.UTC(2026, 0, 1),
      cachedModels: [{ id: 'public', upstreamData: 'wire', pricing: { entries: [{ rates: { input_tokens: '0.02' } }] } }],
    }),
    'public',
    Date.UTC(2026, 0, 1, 1),
  );
  assertEquals(resolved.status, 'unpriced');
});

test('ollama manual model with publicModelId override resolves static pricing via upstreamModelId', () => {
  const resolved = resolveUsagePricing(
    upstream('ollama', {}, {
      manualModels: [{ kind: 'generation', endpoints: { openaiChatCompletions: {} }, upstreamModelId: 'gpt-oss:120b', publicModelId: 'my-oss' }],
    }),
    'my-oss',
    Date.UTC(2026, 0, 1, 1),
  );
  assertEquals(resolved.status, 'priced');
});

test('claude-code resolves dated model pricing by public model id', () => {
  const resolved = resolveUsagePricing(
    upstream('claude-code', {}),
    'claude-sonnet-4-5',
    Date.UTC(2026, 0, 1, 1),
  );
  assertEquals(resolved.status, 'priced');
});

test('resolveUsagePricing rejects unhandled upstream kinds', () => {
  expect(() => resolveUsagePricing(upstream('acme-ai', {}), 'gpt-5', Date.UTC(2026, 0, 1, 1))).toThrow();
});
