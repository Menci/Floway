import { afterEach, describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { fetchCustomModels } from '../src/fetch-models.ts';
import {
  customModelMetadataRegistry,
  validateCustomModelMetadataProvider,
  type CustomModelMetadataProvider,
  type CustomModelMetadataStorageBindings,
} from '../src/metadata-providers.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher } from '@floway-dev/http';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamModelConfig, UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

interface TestKv {
  get<T = unknown>(key: string): Promise<{ readonly value: T } | null>;
  set(key: string, value: unknown): Promise<void>;
}

const createTestStorage = (): CustomModelMetadataStorageBindings<TestKv, Record<string, never>> => {
  const entries = new Map<string, unknown>();
  return {
    kv: {
      async get<T = unknown>(key: string) {
        return entries.has(key) ? { value: entries.get(key) as T } : null;
      },
      async set(key: string, value: unknown) {
        entries.set(key, structuredClone(value));
      },
    },
    files: {},
  };
};

const dummyRuntimeRepo: UpstreamRuntimeRepo = {
  recordUpstreamMetric: () => Promise.resolve(),
  upstreams: {
    getById: () => Promise.resolve(null),
    saveState: () => Promise.resolve(),
  },
};

const makeCustomRecord = (metadataProviders?: string[]): UpstreamRecord => ({
  id: 'up_custom_meta',
  kind: 'custom',
  name: 'Custom Meta',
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
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-secret',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: true, authStyle: 'bearer' as const },
    ...(metadataProviders !== undefined ? { metadataProviders } : {}),
  },
  state: null,
});

afterEach(() => {
  customModelMetadataRegistry.resetForTesting();
});

describe('customModelMetadataRegistry', () => {
  test('validates providers loudly, replaces overlays atomically, and isolates cross-plugin conflicts', () => {
    const storageA = createTestStorage();
    const storageB = createTestStorage();

    expect(() => validateCustomModelMetadataProvider({
      id: 'acme.a:empty',
      displayName: 'Missing hooks',
    })).toThrow();

    expect(() => validateCustomModelMetadataProvider({
      id: 'acme.a:blank',
      displayName: '   ',
      enrichModels: (models: readonly UpstreamModelConfig[]) => models,
    })).toThrow();

    const p1: CustomModelMetadataProvider = {
      id: 'acme.a:p1',
      displayName: 'Provider One',
      enrichModels: models => models,
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(true);
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(false);
    expect(customModelMetadataRegistry.find('acme.a:p1')?.pluginId).toBe('acme.a');
    expect(customModelMetadataRegistry.list()).toHaveLength(1);

    expect(() => customModelMetadataRegistry.setPluginOverlay('acme.b', [
      { id: 'acme.a:p1', displayName: 'Hijack', enrichModels: models => models },
    ], storageB)).toThrow();
    expect(customModelMetadataRegistry.getPluginOwner('acme.a:p1')).toBe('acme.a');

    const p2: CustomModelMetadataProvider = {
      id: 'acme.a:p2',
      displayName: 'Provider Two',
      parseRawModel: (_raw, parsed) => parsed,
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p2], storageA)).toBe(true);
    expect(customModelMetadataRegistry.find('acme.a:p1')).toBeUndefined();
    expect(customModelMetadataRegistry.find('acme.a:p2')).toBeDefined();

    expect(customModelMetadataRegistry.clearPluginOverlay('acme.a')).toBe(true);
    expect(customModelMetadataRegistry.clearPluginOverlay('acme.a')).toBe(false);
    expect(customModelMetadataRegistry.list()).toEqual([]);
  });
});

describe('custom upstream model metadata enrichment', () => {
  test('omits rawItems when metadataProviders is unset or empty', async () => {
    const { config } = assertCustomUpstreamRecord(makeCustomRecord());
    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o', vendor_meta: { tier: 'pro' } }] }),
      async () => {
        const res = await fetchCustomModels(config, directFetcher);
        expect(res.data).toHaveLength(1);
        expect(res.rawItems).toBeUndefined();
      },
    );
  });

  test('chains parseRawModel and async enrichModels with ctx.kv in declared order without leaking rawItem', async () => {
    const storageA = createTestStorage();
    const storageB = createTestStorage();
    await storageB.kv.set('pricing:acme-pro', {
      entries: [{ rates: { input_tokens: '2.5', output_tokens: '10' } }],
    });

    const trace: string[] = [];

    customModelMetadataRegistry.setPluginOverlay('acme.raw', [{
      id: 'acme.raw:vendor-fields',
      displayName: 'Vendor Fields',
      parseRawModel(rawItem, parsed, ctx) {
        trace.push(`raw:${parsed.upstreamModelId}:${ctx.upstreamId}:${ctx.authStyle}`);
        const raw = rawItem as { vendor_context?: number; vendor_label?: string };
        if (raw.vendor_context === undefined) {
          parsed.display_name = 'Mutated Clone';
          return;
        }
        return {
          ...parsed,
          display_name: raw.vendor_label ?? parsed.display_name,
          limits: {
            ...parsed.limits,
            max_context_window_tokens: raw.vendor_context,
          },
          ...({ rawItem } as Record<string, unknown>),
        } as UpstreamModelConfig;
      },
    }], storageA);

    customModelMetadataRegistry.setPluginOverlay('acme.pricing', [{
      id: 'acme.pricing:kv-rates',
      displayName: 'KV Rates',
      async enrichModels(models, ctx) {
        trace.push(`enrich:${models.map(m => m.upstreamModelId).join(',')}`);
        expect(ctx.baseUrl).toBe('https://custom.example.com');
        expect(ctx.signal?.aborted).toBe(false);
        const results: UpstreamModelConfig[] = [];
        for (const model of models) {
          const cached = await ctx.kv.get<NonNullable<UpstreamModelConfig['pricing']>>(
            `pricing:${model.upstreamModelId}`,
          );
          results.push(cached ? { ...model, pricing: cached.value } : model);
        }
        return results;
      },
    }], storageB);

    const record = makeCustomRecord(['acme.raw:vendor-fields', 'acme.pricing:kv-rates']);
    const manualModels: UpstreamModelConfig[] = [{
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
      upstreamModelId: 'pinned-model',
      display_name: 'Pinned Manual',
    }];
    const controller = new AbortController();

    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [
          { id: 'acme-pro', created: 1700000000, owned_by: 'acme', vendor_context: 256000, vendor_label: 'Acme Pro' },
          { id: 'acme-lite', created: 1700000001, owned_by: 'acme' },
          { id: 'pinned-model', vendor_context: 999999 },
        ],
      }),
      async () => {
        const models = await customUpstreamRegistration.getModels(record, {
          fetcher: directFetcher,
          repo: dummyRuntimeRepo,
          manualModels,
          signal: controller.signal,
        });

        expect(trace).toEqual([
          'raw:acme-pro:up_custom_meta:bearer',
          'raw:acme-lite:up_custom_meta:bearer',
          'enrich:acme-pro,acme-lite',
        ]);

        const pinned = models.find(m => m.id === 'pinned-model');
        expect(pinned?.display_name).toBe('Pinned Manual');

        const pro = models.find(m => m.id === 'acme-pro');
        expect(pro?.display_name).toBe('Acme Pro');
        expect(pro?.created).toBe(1700000000);
        expect(pro?.owned_by).toBe('acme');
        expect(pro?.limits).toEqual({ max_context_window_tokens: 256000 });
        expect(pro?.pricing).toEqual({
          entries: [{ rates: { input_tokens: '2.5', output_tokens: '10' } }],
        });
        expect('rawItem' in (pro as unknown as Record<string, unknown>)).toBe(false);

        const lite = models.find(m => m.id === 'acme-lite');
        expect(lite?.owned_by).toBe('acme');
        expect(lite?.display_name).toBeUndefined();
      },
    );
  });

  test('fails loudly when a configured metadata provider is missing or returns malformed data', async () => {
    const missingRecord = makeCustomRecord(['acme.missing:provider']);
    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(missingRecord, {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toThrow();
      },
    );

    customModelMetadataRegistry.setPluginOverlay('acme.bad', [{
      id: 'acme.bad:return-non-array',
      displayName: 'Bad Return',
      enrichModels: (() => 'not-an-array') as unknown as NonNullable<CustomModelMetadataProvider['enrichModels']>,
    }], createTestStorage());

    const badRecord = makeCustomRecord(['acme.bad:return-non-array']);
    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(badRecord, {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toThrow();
      },
    );
  });

  test('tracks metadataProviders in sameRemoteConnection and modelRefreshPluginRequirements', () => {
    const base = makeCustomRecord();
    const one = makeCustomRecord(['acme.meta:a']);
    const two = makeCustomRecord(['acme.meta:a', 'acme.meta:b']);
    const reordered = makeCustomRecord(['acme.meta:b', 'acme.meta:a']);

    expect(customUpstreamRegistration.sameRemoteConnection?.(base, makeCustomRecord())).toBe(true);
    expect(customUpstreamRegistration.sameRemoteConnection?.(one, makeCustomRecord(['acme.meta:a']))).toBe(true);
    expect(customUpstreamRegistration.sameRemoteConnection?.(base, one)).toBe(false);
    expect(customUpstreamRegistration.sameRemoteConnection?.(two, reordered)).toBe(false);

    expect(customUpstreamRegistration.modelRefreshPluginRequirements?.(base)).toBeUndefined();
    expect(customUpstreamRegistration.modelRefreshPluginRequirements?.(two)).toEqual({
      customModelMetadata: ['acme.meta:a', 'acme.meta:b'],
    });

    const fetchDisabled = makeCustomRecord(['acme.meta:a']);
    (fetchDisabled.config as { modelsFetch: { enabled: boolean } }).modelsFetch.enabled = false;
    expect(customUpstreamRegistration.modelRefreshPluginRequirements?.(fetchDisabled)).toBeUndefined();
  });
});
