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
import {
  customModelMetadataRegistry,
  type CustomModelMetadataProvider,
} from '@floway-dev/upstream-custom';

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

const makeMetaManifest = (
  providers: Array<{ id: string; displayName: string }> = [{ id: PROVIDER_ID, displayName: 'Acme Pricing' }],
  version = '1.0.0',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: PLUGIN_ID,
  name: 'Acme Catalog Meta',
  version,
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { customModelMetadata: providers },
  server: { entry: 'server/index.mjs' },
});

const packMetaPlugin = (manifest: PluginManifest, tag = 'v1'): Uint8Array =>
  buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': `export default () => ({ setup() { /* ${tag} */ } });`,
  });

interface MetaPluginContext extends PluginServerContext {
  readonly registerCustomModelMetadata: (provider: CustomModelMetadataProvider) => void;
}

const installMetaPluginLoader = (
  registerFn: (ctx: MetaPluginContext, source: string) => void,
): void => {
  const loader: PluginServerLoader = {
    loadServerModule({ source }) {
      return Promise.resolve({
        setup(ctx) {
          registerFn(ctx as MetaPluginContext, source);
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
  test('lists providers, persists/exports/imports metadataProviders, guards uninstall & breaking updates with 409, and fails loudly when disabled', async () => {
    const { repo, adminSession } = await setupAppTest({ upstream: null });
    installMetaPluginLoader((ctx, source) => {
      if (source.includes('drop-provider')) {
        ctx.registerCustomModelMetadata({
          id: `${PLUGIN_ID}:other`,
          displayName: 'Other',
          enrichModels: models => models,
        });
        return;
      }
      ctx.registerCustomModelMetadata({
        id: PROVIDER_ID,
        displayName: 'Acme Pricing',
        parseRawModel(rawItem, parsed) {
          const raw = rawItem as { custom_ctx?: number };
          return raw.custom_ctx
            ? { ...parsed, limits: { max_context_window_tokens: raw.custom_ctx } }
            : undefined;
        },
      });
    });

    // Unauthenticated rejected
    expect((await requestApp('/api/upstreams/custom/metadata-providers', {})).status).toBe(401);

    // Empty initially
    const emptyRes = await requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ providers: [] });

    // Install plugin
    const installRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(packMetaPlugin(makeMetaManifest())),
    });
    expect(installRes.status).toBe(201);

    // Non-admin user can also read provider options
    const userSession = (await repo.sessions.create(2, null)).id;
    const listRes = await requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': userSession },
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      providers: [{ id: PROVIDER_ID, displayName: 'Acme Pricing', pluginId: PLUGIN_ID }],
    });

    // Create custom upstream with metadataProviders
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

    // Export / import round-trip preserves metadataProviders
    const exportRes = await requestApp('/api/export', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as {
      version: number;
      data: { upstreams: Array<{ id: string; config: { metadataProviders?: string[] } }> };
    };
    expect(exported.data.upstreams.find(u => u.id === created.id)?.config.metadataProviders).toEqual([PROVIDER_ID]);

    const importRes = await requestApp('/api/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ version: exported.version, mode: 'replace', data: exported.data }),
    });
    expect(importRes.status).toBe(200);
    const afterImport = (await repo.upstreams.getById(created.id))!;
    expect((afterImport.config as { metadataProviders?: string[] }).metadataProviders).toEqual([PROVIDER_ID]);

    // Replace-mode import clears existing sessions, so mint a fresh admin session.
    const postImportSession = (await repo.sessions.create(1, null)).id;

    // Uninstall blocked with 409 + inUse
    const blockedUninstall = await requestApp(`/api/plugins/${PLUGIN_ID}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': postImportSession },
    });
    expect(blockedUninstall.status).toBe(409);
    expect(await blockedUninstall.json()).toMatchObject({
      inUse: [{
        contributionType: 'customModelMetadata',
        contributionId: PROVIDER_ID,
        resourceId: created.id,
        resourceName: 'Acme Custom',
      }],
    });

    // Update dropping the referenced provider is blocked with 409 + inUse
    const dropUpdateRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': postImportSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(packMetaPlugin(
        makeMetaManifest([{ id: `${PLUGIN_ID}:other`, displayName: 'Other' }], '2.0.0'),
        'drop-provider',
      )),
    });
    expect(dropUpdateRes.status).toBe(409);
    expect(await dropUpdateRes.json()).toMatchObject({
      inUse: [{
        contributionType: 'customModelMetadata',
        contributionId: PROVIDER_ID,
        resourceId: created.id,
      }],
    });

    // Disable removes provider from /metadata-providers and causes model refresh to fail loudly
    const disableRes = await requestApp(`/api/plugins/${PLUGIN_ID}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': postImportSession,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const listAfterDisable = await requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': postImportSession },
    });
    expect(await listAfterDisable.json()).toEqual({ providers: [] });

    await withMockedFetch(
      () => jsonResponse({ object: 'list', data: [{ id: 'acme-1', custom_ctx: 128000 }] }),
      async () => {
        const failedRefresh = await requestApp(`/api/upstreams/${created.id}/list-models`, {
          method: 'POST',
          headers: { 'x-floway-session': postImportSession },
        });
        expect(failedRefresh.status).toBe(500);
        const body = (await failedRefresh.json()) as { error: { message: string } };
        expect(body.error.message).toContain(PROVIDER_ID);
      },
    );

    // Clear metadataProviders via PATCH [] unblocks uninstall
    const patchClearRes = await requestApp(`/api/upstreams/${created.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': postImportSession,
      },
      body: JSON.stringify({ config: { metadataProviders: [] } }),
    });
    expect(patchClearRes.status).toBe(200);
    expect(((await patchClearRes.json()) as { config: Record<string, unknown> }).config.metadataProviders).toBeUndefined();

    const uninstallRes = await requestApp(`/api/plugins/${PLUGIN_ID}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': postImportSession },
    });
    expect(uninstallRes.status).toBe(200);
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
      ctx.registerCustomModelMetadata({
        id: PROVIDER_ID,
        displayName: 'Acme Pricing',
        parseRawModel(rawItem, parsed) {
          const raw = rawItem as { vendor_ctx?: number };
          return raw.vendor_ctx !== undefined
            ? { ...parsed, limits: { max_context_window_tokens: raw.vendor_ctx } }
            : undefined;
        },
        async enrichModels(models, metaCtx) {
          const count = await metaCtx.kv.increment('refresh-count');
          return models.map((model): UpstreamModelConfig => ({
            ...model,
            display_name: `${model.upstreamModelId} #${count}`,
            pricing: { entries: [{ rates: { input_tokens: '1.5', output_tokens: '6' } }] },
          }));
        },
      });
    });

    // Install plugin in lazy mode: stays standby (not activated)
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
    expect(customModelMetadataRegistry.has(PROVIDER_ID)).toBe(false);

    // Listing dropdown options does NOT activate the plugin in lazy mode
    const optionsRes = await lazyHarness.requestApp('/api/upstreams/custom/metadata-providers', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(optionsRes.status).toBe(200);
    expect(await optionsRes.json()).toEqual({
      providers: [{ id: PROVIDER_ID, displayName: 'Acme Pricing', pluginId: PLUGIN_ID }],
    });
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Create custom upstream with metadataProviders (modelsFetch enabled, disabled upstream so background refresh doesn't race)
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

    // Explicit POST /list-models leases the metadata provider lazily and persists enriched models (without rawItem)
    await withMockedFetch(
      () => jsonResponse({
        object: 'list',
        data: [{ id: 'lazy-model', vendor_ctx: 200000, secret_vendor_blob: 'do-not-store' }],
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
        expect('rawItem' in (body.data[0] as Record<string, unknown>)).toBe(false);
        expect('secret_vendor_blob' in (body.data[0] as Record<string, unknown>)).toBe(false);
      },
    );
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([PLUGIN_ID]);

    // Now reset active plugins (simulate fresh Cloudflare Worker isolate) and run scheduled refreshAllUpstreamModels
    lazyManager.resetForTesting();
    customModelMetadataRegistry.resetForTesting();
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Enable the upstream and expire its cache so scheduled refresh picks it up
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
    expect('rawItem' in (refreshedModels[0]!.model as unknown as Record<string, unknown>)).toBe(false);
  });
});
