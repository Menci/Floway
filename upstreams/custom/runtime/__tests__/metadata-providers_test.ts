import { afterEach, describe, expect, test } from 'vitest';

import { assertCustomUpstreamRecord } from '../src/config.ts';
import { fetchCustomModels } from '../src/fetch-models.ts';
import {
  customModelMetadataRegistry,
  type CustomModelMetadataFileStore,
  type CustomModelMetadataKvEntry,
  type CustomModelMetadataKvStore,
  type CustomModelMetadataProvider,
  type CustomModelMetadataStorageBindings,
} from '../src/metadata-providers.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import { directFetcher } from '@floway-dev/http';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamModelConfig, UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

const createMemoryStorage = (): CustomModelMetadataStorageBindings => {
  const kvMap = new Map<string, { value: unknown; version: number; expiresAt: number | null; updatedAt: number }>();
  const fileMap = new Map<string, { data: Uint8Array; contentType: string; expiresAt: number | null; updatedAt: number }>();

  const kv: CustomModelMetadataKvStore = {
    async get<T = unknown>(key: string): Promise<CustomModelMetadataKvEntry<T> | null> {
      const entry = kvMap.get(key);
      return entry ? { key, value: entry.value as T, version: entry.version, expiresAt: entry.expiresAt, updatedAt: entry.updatedAt } : null;
    },
    async set(key: string, value: unknown, options?: { readonly ttlMs?: number }): Promise<number> {
      const version = (kvMap.get(key)?.version ?? 0) + 1;
      const now = Date.now();
      kvMap.set(key, { value: structuredClone(value), version, expiresAt: options?.ttlMs ? now + options.ttlMs : null, updatedAt: now });
      return version;
    },
    async setIfAbsent(key: string, value: unknown, options?: { readonly ttlMs?: number }) {
      if (kvMap.has(key)) return { ok: false };
      const version = await kv.set(key, value, options);
      return { ok: true, version };
    },
    async compareAndSet(key: string, expectedVersion: number, value: unknown, options?: { readonly ttlMs?: number }) {
      if (kvMap.get(key)?.version !== expectedVersion) return { ok: false };
      const version = await kv.set(key, value, options);
      return { ok: true, version };
    },
    async increment(key: string, delta = 1, options?: { readonly ttlMs?: number }) {
      const prev = kvMap.get(key);
      const next = (typeof prev?.value === 'number' ? prev.value : 0) + delta;
      await kv.set(key, next, options);
      return next;
    },
    async delete(key: string): Promise<boolean> {
      return kvMap.delete(key);
    },
    async list<T = unknown>(): Promise<CustomModelMetadataKvEntry<T>[]> {
      return [...kvMap.entries()].map(([key, entry]) => ({
        key,
        value: entry.value as T,
        version: entry.version,
        expiresAt: entry.expiresAt,
        updatedAt: entry.updatedAt,
      }));
    },
  };

  const files: CustomModelMetadataFileStore = {
    async get(key: string) {
      const entry = fileMap.get(key);
      return entry ? { key, data: entry.data, contentType: entry.contentType, sizeBytes: entry.data.byteLength, expiresAt: entry.expiresAt, updatedAt: entry.updatedAt } : null;
    },
    async head(key: string) {
      const entry = fileMap.get(key);
      return entry ? { key, contentType: entry.contentType, sizeBytes: entry.data.byteLength, expiresAt: entry.expiresAt, updatedAt: entry.updatedAt } : null;
    },
    async put(key: string, data: Uint8Array | string, options?: { readonly contentType?: string; readonly ttlMs?: number }) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      const contentType = options?.contentType ?? (typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
      const now = Date.now();
      const expiresAt = options?.ttlMs ? now + options.ttlMs : null;
      fileMap.set(key, { data: bytes, contentType, expiresAt, updatedAt: now });
      return { key, contentType, sizeBytes: bytes.byteLength, expiresAt, updatedAt: now };
    },
    async delete(key: string) {
      return fileMap.delete(key);
    },
    async list() {
      return [...fileMap.entries()].map(([key, entry]) => ({
        key,
        contentType: entry.contentType,
        sizeBytes: entry.data.byteLength,
        expiresAt: entry.expiresAt,
        updatedAt: entry.updatedAt,
      }));
    },
  };

  return { kv, files };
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
    const storageA = createMemoryStorage();
    const storageB = createMemoryStorage();

    expect(() => customModelMetadataRegistry.setPluginOverlay('acme.a', [
      { id: 'acme.a:empty', displayName: 'Missing hooks' } as CustomModelMetadataProvider,
    ], storageA)).toThrow('parseRawModel or enrichModels');

    expect(() => customModelMetadataRegistry.setPluginOverlay('acme.a', [
      { id: 'acme.a:blank', displayName: '   ', enrichModels: models => models },
    ], storageA)).toThrow('displayName');

    const p1: CustomModelMetadataProvider = {
      id: 'acme.a:p1',
      displayName: 'Provider One',
      enrichModels: models => models,
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(true);
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p1], storageA)).toBe(false);
    expect(customModelMetadataRegistry.find('acme.a:p1')?.pluginId).toBe('acme.a');
    expect(customModelMetadataRegistry.list()).toHaveLength(1);

    // Cross-plugin conflict leaves existing overlay untouched.
    expect(() => customModelMetadataRegistry.setPluginOverlay('acme.b', [
      { id: 'acme.a:p1', displayName: 'Hijack', enrichModels: models => models },
    ], storageB)).toThrow('conflicts with plugin "acme.a"');
    expect(customModelMetadataRegistry.getPluginOwner('acme.a:p1')).toBe('acme.a');

    // Atomic replacement swaps out p1 for p2.
    const p2: CustomModelMetadataProvider = {
      id: 'acme.a:p2',
      displayName: 'Provider Two',
      parseRawModel: (_raw, parsed) => parsed,
    };
    expect(customModelMetadataRegistry.setPluginOverlay('acme.a', [p2], storageA)).toBe(true);
    expect(customModelMetadataRegistry.has('acme.a:p1')).toBe(false);
    expect(customModelMetadataRegistry.has('acme.a:p2')).toBe(true);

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
    const storageA = createMemoryStorage();
    const storageB = createMemoryStorage();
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
          // Mutate clone and return void: mutation must not affect parsed model.
          (parsed as unknown as Record<string, unknown>).rawItem = rawItem;
          return;
        }
        return {
          ...parsed,
          display_name: raw.vendor_label ?? parsed.display_name,
          limits: {
            ...parsed.limits,
            max_context_window_tokens: raw.vendor_context,
          },
          // Attempt to smuggle rawItem: validator must strip unknown keys.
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
        expect('rawItem' in (lite as unknown as Record<string, unknown>)).toBe(false);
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
        ).rejects.toThrow('acme.missing:provider');
      },
    );

    customModelMetadataRegistry.setPluginOverlay('acme.bad', [{
      id: 'acme.bad:return-non-array',
      displayName: 'Bad Return',
      enrichModels: (() => 'not-an-array') as unknown as NonNullable<CustomModelMetadataProvider['enrichModels']>,
    }], createMemoryStorage());

    const badRecord = makeCustomRecord(['acme.bad:return-non-array']);
    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'gpt-4o' }] }),
      async () => {
        await expect(
          customUpstreamRegistration.getModels(badRecord, {
            fetcher: directFetcher,
            repo: dummyRuntimeRepo,
          }),
        ).rejects.toThrow('acme.bad:return-non-array');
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
