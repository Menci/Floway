import { afterEach, describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { fetchCustomModels } from '../src/fetch-models.ts';
import {
  customModelMetadataRegistry,
  validateCustomModelMetadataRegistration,
  type CustomModelMetadataRegistration,
  type CustomModelMetadataStorageBindings,
} from '../src/metadata-providers.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher } from '@floway-dev/http';
import type { PluginFileStore, PluginKvStore } from '@floway-dev/plugin-contracts';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  UpstreamPluginDependencyUnavailableError,
  type UpstreamModelConfig,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

const createTestStorage = (): CustomModelMetadataStorageBindings => {
  const entries = new Map<string, unknown>();
  const kv = {
    async get<T = unknown>(key: string) {
      return entries.has(key)
        ? { key, value: structuredClone(entries.get(key)) as T, version: 1, expiresAt: null, updatedAt: '' }
        : null;
    },
    async set(key: string, value: unknown) {
      entries.set(key, structuredClone(value));
    },
  } as unknown as PluginKvStore;
  return {
    kv,
    files: {} as PluginFileStore,
  };
};

const dummyRuntimeRepo: UpstreamRuntimeRepo = {
  recordUpstreamMetric: () => Promise.resolve(),
  upstreams: {
    getById: () => Promise.resolve(null),
    saveState: () => Promise.resolve(),
  },
};

const makeCustomRecord = (
  metadataProviders?: string[],
  endpoints: Record<string, Record<string, never>> = { openaiChatCompletions: {} },
): UpstreamRecord => ({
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
    endpoints,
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
  test('validates registrations loudly and replaces overlays atomically', () => {
    const storageA = createTestStorage();

    expect(() => validateCustomModelMetadataRegistration('bare-id', () => [])).toThrow();
    expect(() => validateCustomModelMetadataRegistration('acme.a:empty', 'not-a-fn')).toThrow();

    const p1: CustomModelMetadataRegistration = {
      id: 'acme.a:p1',
      enricher: entries => entries.map(entry => entry.model),
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(true);
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(false);
    expect(customModelMetadataRegistry.find('acme.a:p1')?.pluginId).toBe('acme.a');

    const p2: CustomModelMetadataRegistration = {
      id: 'acme.a:p2',
      enricher: entries => entries.map(entry => entry.model),
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p2], storageA)).toBe(true);
    expect(customModelMetadataRegistry.find('acme.a:p1')).toBeUndefined();
    expect(customModelMetadataRegistry.find('acme.a:p2')).toBeDefined();

    expect(customModelMetadataRegistry.clearPluginOverlay('acme.a')).toBe(true);
    expect(customModelMetadataRegistry.clearPluginOverlay('acme.a')).toBe(false);
    expect(customModelMetadataRegistry.find('acme.a:p2')).toBeUndefined();
  });
});

describe('custom upstream model metadata enrichment', () => {
  test('chains sequential batch enrichers with rawItem cloning, synthetic models, ctx.kv, and ctx.signal without leaking rawItem', async () => {
    const storageA = createTestStorage();
    const storageB = createTestStorage();
    await storageB.kv.set('pricing:acme-pro', {
      entries: [{ rates: { input_tokens: '2.5', output_tokens: '10' } }],
    });

    const trace: string[] = [];

    customModelMetadataRegistry.setPluginOverlay('acme.raw', [{
      id: 'acme.raw:vendor-fields',
      enricher(entries, ctx) {
        trace.push(`raw:${ctx.pluginId}:${ctx.upstreamId}:${ctx.authStyle}:${entries.map(e => e.model.upstreamModelId).join(',')}`);
        expect(ctx.signal).toBe(controller.signal);
        const mapped = entries.map(({ model, rawItem }) => {
          const raw = rawItem as { vendor_context?: number; vendor_label?: string; mutated?: boolean };
          // Mutating rawItem in a non-last enricher must not leak to the next enricher.
          raw.mutated = true;
          if (raw.vendor_context === undefined) {
            return model;
          }
          return {
            ...model,
            display_name: raw.vendor_label ?? model.display_name,
            limits: {
              ...model.limits,
              max_context_window_tokens: raw.vendor_context,
            },
            ...({ rawItem } as Record<string, unknown>),
          } as UpstreamModelConfig;
        });
        return [
          ...mapped,
          {
            kind: 'generation',
            endpoints: { openaiChatCompletions: {} },
            upstreamModelId: 'acme-synthetic',
            display_name: 'Synthetic',
          },
        ];
      },
    }], storageA);

    customModelMetadataRegistry.setPluginOverlay('acme.pricing', [{
      id: 'acme.pricing:kv-rates',
      async enricher(entries, ctx) {
        trace.push(`enrich:${ctx.pluginId}:${entries.map(e => e.model.upstreamModelId).join(',')}`);
        expect(ctx.baseUrl).toBe('https://custom.example.com');
        expect(ctx.signal).toBe(controller.signal);
        expect(ctx.signal.aborted).toBe(false);
        const results: UpstreamModelConfig[] = [];
        for (const { model, rawItem } of entries) {
          if (model.upstreamModelId === 'acme-synthetic') {
            expect(rawItem).toBeUndefined();
          } else {
            expect((rawItem as { mutated?: boolean }).mutated).toBeUndefined();
          }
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
      request => {
        expect(request.signal.aborted).toBe(false);
        return jsonResponse({
          object: 'list',
          data: [
            { id: 'acme-pro', created: 1700000000, owned_by: 'acme', vendor_context: 256000, vendor_label: 'Acme Pro' },
            { id: 'acme-lite', created: 1700000001, owned_by: 'acme' },
            { id: 'pinned-model', vendor_context: 999999 },
          ],
        });
      },
      async () => {
        const models = await customUpstreamRegistration.getModels(record, {
          fetcher: directFetcher,
          repo: dummyRuntimeRepo,
          manualModels,
          signal: controller.signal,
        });

        expect(trace).toEqual([
          'raw:acme.raw:up_custom_meta:bearer:acme-pro,acme-lite',
          'enrich:acme.pricing:acme-pro,acme-lite,acme-synthetic',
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

        const synthetic = models.find(m => m.id === 'acme-synthetic');
        expect(synthetic?.display_name).toBe('Synthetic');
        expect(synthetic?.created).toBeUndefined();
        expect(synthetic?.owned_by).toBeUndefined();
      },
    );
  });

  test('always passes a real AbortSignal to enrichers and stops before invoking subsequent enrichers when aborted', async () => {
    let observedDefaultSignal: AbortSignal | undefined;
    customModelMetadataRegistry.setPluginOverlay('acme.signal', [{
      id: 'acme.signal:default',
      enricher(entries, ctx) {
        observedDefaultSignal = ctx.signal;
        return entries.map(e => e.model);
      },
    }], createTestStorage());

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] }),
      async () => {
        await customUpstreamRegistration.getModels(makeCustomRecord(['acme.signal:default']), {
          fetcher: directFetcher,
          repo: dummyRuntimeRepo,
        });
      },
    );
    expect(observedDefaultSignal).toBeInstanceOf(AbortSignal);
    expect(observedDefaultSignal?.aborted).toBe(false);

    const abortController = new AbortController();
    let secondInvoked = false;
    customModelMetadataRegistry.setPluginOverlay('acme.abort', [
      {
        id: 'acme.abort:first',
        enricher(entries) {
          abortController.abort(new Error('client disconnected'));
          return entries.map(e => e.model);
        },
      },
      {
        id: 'acme.abort:second',
        enricher(entries) {
          secondInvoked = true;
          return entries.map(e => e.model);
        },
      },
    ], createTestStorage());

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(
            makeCustomRecord(['acme.abort:first', 'acme.abort:second']),
            {
              fetcher: directFetcher,
              repo: dummyRuntimeRepo,
              signal: abortController.signal,
            },
          ),
        ).rejects.toThrow('client disconnected');
      },
    );
    expect(secondInvoked).toBe(false);
  });

  test('throws UpstreamPluginDependencyUnavailableError before outbound /models fetch when a configured provider is missing and rejects malformed outputs', async () => {
    const missingRecord = makeCustomRecord(['acme.missing:provider']);
    let fetchCalls = 0;
    await withMockedFetch(
      () => {
        fetchCalls += 1;
        return jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] });
      },
      async () => {
        await expect(
          customUpstreamRegistration.getModels(missingRecord, {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toBeInstanceOf(UpstreamPluginDependencyUnavailableError);
      },
    );
    expect(fetchCalls).toBe(0);

    customModelMetadataRegistry.setPluginOverlay('acme.bad', [{
      id: 'acme.bad:return-non-array',
      enricher: (() => 'not-an-array') as unknown as CustomModelMetadataEnricher,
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

  test('rejects duplicate upstreamModelId or (publicModelId, kind) collisions', async () => {
    customModelMetadataRegistry.setPluginOverlay('acme.dup', [{
      id: 'acme.dup:alias-collision',
      enricher: entries => entries.map(({ model }) => ({ ...model, publicModelId: 'shared-alias' })),
    }], createTestStorage());

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'model-a' }, { id: 'model-b' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(makeCustomRecord(['acme.dup:alias-collision']), {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toThrow();
      },
    );

    customModelMetadataRegistry.setPluginOverlay('acme.dup-upstream', [{
      id: 'acme.dup-upstream:dup',
      enricher: entries => [
        entries[0]!.model,
        { ...entries[0]!.model, publicModelId: 'other-public' },
      ],
    }], createTestStorage());

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'model-a' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(makeCustomRecord(['acme.dup-upstream:dup']), {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toThrow();
      },
    );
  });

  test('skips unroutable auto entries when config.endpoints is empty so identity metadata providers succeed', async () => {
    customModelMetadataRegistry.setPluginOverlay('acme.identity', [{
      id: 'acme.identity:noop',
      enricher: entries => entries.map(entry => entry.model),
    }], createTestStorage());

    const emptyEndpointsRecord = makeCustomRecord(['acme.identity:noop'], {});
    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [
          { id: 'unroutable-chat-model' },
          { id: 'text-embedding-3-small' },
        ],
      }),
      async () => {
        const models = await customUpstreamRegistration.getModels(emptyEndpointsRecord, {
          fetcher: directFetcher,
          repo: dummyRuntimeRepo,
        });
        expect(models.map(m => m.id)).toEqual(['text-embedding-3-small']);
        expect(models[0]?.kind).toBe('embedding');
      },
    );
  });

  test('only captures rawItems in fetchCustomModels when captureRawItems is enabled', async () => {
    const { config } = assertCustomUpstreamRecord(makeCustomRecord(['acme.meta:only-enrich']));
    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o', secret_blob: 'huge' }] }),
      async () => {
        const withoutRaw = await fetchCustomModels(config, directFetcher);
        expect(withoutRaw.rawItems).toBeUndefined();
        const withRaw = await fetchCustomModels(config, directFetcher, { captureRawItems: true });
        expect(withRaw.rawItems).toEqual([{ id: 'gpt-4o', secret_blob: 'huge' }]);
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
