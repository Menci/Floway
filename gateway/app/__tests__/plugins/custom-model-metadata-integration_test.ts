import { crc32 } from 'node:zlib';

import { afterEach, describe, expect, test } from 'vitest';

import { createApp } from '../../src/app.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from '../../src/upstreams/index.ts';
import { MOCKED_FETCH_EGRESS, requestApp, setupAppTest } from '../test-utils/app.ts';
import { refreshAllUpstreamModels } from '@floway-dev/gateway-catalog';
import { resetCompiledDataPlaneForTesting } from '@floway-dev/gateway-data-plane/testing';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
} from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { getFileStore } from '@floway-dev/platform';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { upstreamRegistry, type UpstreamModelConfig } from '@floway-dev/upstream';
import { customModelMetadataRegistry } from '@floway-dev/upstream-custom';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

const utf8 = new TextEncoder();

const buildZipArchive = (entries: Readonly<Record<string, string>>): Uint8Array => {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;
  let entryCount = 0;

  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = utf8.encode(name);
    const dataBytes = utf8.encode(text);
    const checksum = crc32(dataBytes) >>> 0;

    const localHeader = new ArrayBuffer(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, dataBytes.byteLength, true);
    lv.setUint32(22, dataBytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    new Uint8Array(localHeader, 30).set(nameBytes);

    const centralHeader = new ArrayBuffer(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, dataBytes.byteLength, true);
    cv.setUint32(24, dataBytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    new Uint8Array(centralHeader, 46).set(nameBytes);

    localChunks.push(new Uint8Array(localHeader), dataBytes);
    centralChunks.push(new Uint8Array(centralHeader));
    offset += 30 + nameBytes.byteLength + dataBytes.byteLength;
    entryCount += 1;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entryCount, true);
  ev.setUint16(10, entryCount, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const output = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, new Uint8Array(eocd)]) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return output;
};

const PLUGIN_ID = 'acme.catalog-meta';
const PROVIDER_ID = `${PLUGIN_ID}:pricing`;
const PROVIDER_DISPLAY_NAME = { en: 'Acme Pricing', 'zh-Hans': 'Acme 定价' };

const makeMetaManifest = (): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: PLUGIN_ID,
  name: 'Acme Catalog Meta',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { customModelMetadata: [{ id: PROVIDER_ID, displayName: PROVIDER_DISPLAY_NAME }] },
  server: { entry: 'server/index.mjs' },
});

const packMetaPlugin = (manifest: PluginManifest): Uint8Array =>
  buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': 'export default () => ({ setup() {} });',
  });

interface MetaPluginContext extends PluginServerContext {
  readonly registerCustomModelMetadata: (id: string, enricher: CustomModelMetadataEnricher) => void;
}

const installMetaPluginLoader = (
  registerFn: (ctx: MetaPluginContext) => void,
): void => {
  const loader: PluginServerLoader = {
    loadServerModule() {
      return Promise.resolve({
        setup(ctx) {
          registerFn(ctx as MetaPluginContext);
        },
      });
    },
    evictServerModule() {},
  };
  initPluginServerLoader(loader);
};

afterEach(() => {
  resetPluginServerLoaderForTesting();
  customModelMetadataRegistry.resetForTesting();
});

describe('custom model metadata provider integration', () => {
  test('enforces auth and non-admin read access on /metadata-providers and returns 409 Conflict with modelsCache when the provider plugin is disabled', async () => {
    const { repo, adminSession } = await setupAppTest({ upstream: null });
    installMetaPluginLoader(ctx => {
      ctx.registerCustomModelMetadata(PROVIDER_ID, entries => entries.map(entry => entry.model));
    });

    expect((await requestApp('/api/upstreams/custom/metadata-providers', {})).status).toBe(401);

    const installRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(packMetaPlugin(makeMetaManifest())),
    });
    expect(installRes.status).toBe(201);

    const nonAdminSession = (await repo.sessions.create(2, null)).id;
    const listRes = await requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      providers: [{ id: PROVIDER_ID, displayName: PROVIDER_DISPLAY_NAME, pluginId: PLUGIN_ID }],
    });

    const createRes = await requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({
        kind: 'custom',
        name: 'Acme Custom',
        enabled: false,
        hue: 160,
        config: {
          baseUrl: 'https://custom.example.com',
          apiKey: 'sk-test',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: true, authStyle: 'bearer' },
          metadataProviders: [PROVIDER_ID],
        },
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; config: { metadataProviders?: string[] } };
    expect(created.config.metadataProviders).toEqual([PROVIDER_ID]);

    const disableRes = await requestApp(`/api/plugins/${PLUGIN_ID}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'acme-1', custom_ctx: 128000 }] }),
      async () => {
        const failedRefresh = await requestApp(`/api/upstreams/${created.id}/list-models`, {
          method: 'POST',
          headers: { 'x-floway-session': adminSession },
        });
        expect(failedRefresh.status).toBe(409);
        const body = (await failedRefresh.json()) as {
          error: string;
          modelsCache: { fetchedAt: number | null; lastError: { message: string; at: number } | null; modelCount: number | null };
        };
        expect(body.modelsCache.lastError).not.toBeNull();
        expect(body.modelsCache.lastError?.message).toBe(body.error);
      },
    );
  });

  test('leases metadata provider plugins lazily during list-models and scheduled refresh with real scoped KV storage', async () => {
    const { app: lazyApp, pluginManager: lazyManager } = createApp({
      pluginManagerOptions: { activationMode: 'lazy', maxActiveServerPlugins: 2 },
    });
    const lazyHarness = createAppTestHarness({
      app: lazyApp,
      installDefaultMocks: false,
      onReset: () => {
        lazyManager.resetForTesting();
        customModelMetadataRegistry.resetForTesting();
        upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_REGISTRATIONS.map(r => r.runtime));
        resetCompiledDataPlaneForTesting();
      },
    });

    const { repo, adminSession } = await lazyHarness.setupAppTest({ upstream: null });
    const fileStore = getFileStore();
    installMetaPluginLoader(ctx => {
      ctx.registerCustomModelMetadata(PROVIDER_ID, async (entries, metaCtx) => {
        expect(metaCtx.pluginId).toBe(PLUGIN_ID);
        const count = await metaCtx.kv.increment('refresh-count');
        return entries.map(({ model, rawItem }): UpstreamModelConfig => {
          const raw = rawItem as { vendor_ctx?: number };
          return {
            ...model,
            display_name: `${model.upstreamModelId} #${count}`,
            ...(raw.vendor_ctx !== undefined ? { limits: { max_context_window_tokens: raw.vendor_ctx } } : {}),
            pricing: { entries: [{ rates: { input_tokens: '1.5', output_tokens: '6' } }] },
          };
        });
      });
    });

    const installRes = await lazyHarness.requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(packMetaPlugin(makeMetaManifest())),
    });
    expect(installRes.status).toBe(201);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);
    expect(customModelMetadataRegistry.find(PROVIDER_ID)).toBeUndefined();

    const optionsRes = await lazyHarness.requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(optionsRes.status).toBe(200);
    expect(await optionsRes.json()).toEqual({
      providers: [{ id: PROVIDER_ID, displayName: PROVIDER_DISPLAY_NAME, pluginId: PLUGIN_ID }],
    });
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Start disabled so creation does not schedule a background models refresh and prematurely activate the plugin.
    const createRes = await lazyHarness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({
        kind: 'custom',
        name: 'Lazy Custom',
        enabled: false,
        hue: 180,
        config: {
          baseUrl: 'https://lazy-custom.example.com',
          apiKey: 'sk-lazy',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: true, authStyle: 'bearer' },
          metadataProviders: [PROVIDER_ID],
        },
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'lazy-model', vendor_ctx: 200000 }],
      }),
      async () => {
        const listModelsRes = await lazyHarness.requestApp(`/api/upstreams/${created.id}/list-models`, {
          method: 'POST',
          headers: { 'x-floway-session': adminSession },
        });
        expect(listModelsRes.status).toBe(200);
        const body = (await listModelsRes.json()) as {
          data: Array<{ upstreamModelId: string; display_name?: string; limits?: { max_context_window_tokens?: number }; pricing?: unknown }>;
        };
        expect(body.data).toHaveLength(1);
        expect(body.data[0]).toMatchObject({
          upstreamModelId: 'lazy-model',
          display_name: 'lazy-model #1',
          limits: { max_context_window_tokens: 200000 },
          pricing: { entries: [{ rates: { input_tokens: '1.5', output_tokens: '6' } }] },
        });
      },
    );
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([PLUGIN_ID]);

    // Simulate a cold Cloudflare Worker isolate: drop in-memory plugin state while retaining persisted repo and KV storage.
    lazyManager.resetForTesting();
    customModelMetadataRegistry.resetForTesting();
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const stored = (await repo.upstreams.getById(created.id))!;
    await repo.upstreams.replace({
      previous: stored,
      upstream: { ...stored, enabled: true },
      replaceState: false,
      modelsWrite: { cacheAction: { kind: 'mark-stale' } },
    });
    initRepo(repo);

    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'lazy-model', vendor_ctx: 512000 }],
      }),
      async () => {
        await refreshAllUpstreamModels(
          null,
          (requirements, fn) => lazyManager.withPluginLease(requirements, () => ({ repo, fileStore }), fn),
        );
      },
    );

    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([PLUGIN_ID]);
    const refreshedModels = await repo.upstreamModels.listByUpstream(created.id);
    expect(refreshedModels).toHaveLength(1);
    expect(refreshedModels[0]!.model.display_name).toBe('lazy-model #2');
    expect(refreshedModels[0]!.model.limits).toEqual({ max_context_window_tokens: 512000 });
  });
});
