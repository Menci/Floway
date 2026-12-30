import { crc32 } from 'node:zlib';

import { afterEach, describe, expect, test } from 'vitest';

import { createApp } from '../../src/app.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from '../../src/upstreams/index.ts';
import { buildCustomUpstreamRecord } from '../test-utils/app.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import type { ModelsCatalogFilter, ModelsCatalogFormatter } from '@floway-dev/gateway-data-plane';
import {
  resetCompiledDataPlaneForTesting,
  resetModelsCatalogRegistryForTesting,
} from '@floway-dev/gateway-data-plane/testing';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
} from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginBaseContext,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { getFileStore } from '@floway-dev/platform';
import { withMockedFetch } from '@floway-dev/test-utils';
import { upstreamRegistry } from '@floway-dev/upstream';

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

interface ModelsCatalogSetupContext extends PluginBaseContext {
  readonly registerModelsFilter: (id: string, filter: ModelsCatalogFilter) => void;
  readonly registerModelsFormatter: (id: string, formatter: ModelsCatalogFormatter) => void;
}

const makePluginArchive = (manifest: PluginManifest): Uint8Array =>
  buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': 'export default () => ({ setup() {} });\n',
  });

const { app, pluginManager } = createApp({
  pluginManagerOptions: {
    activationMode: 'lazy',
  },
});

const harness = createAppTestHarness({
  app,
  installDefaultMocks: false,
  onReset: () => {
    pluginManager.resetForTesting();
    upstreamRegistry.replaceAllForTesting(BUILTIN_UPSTREAM_REGISTRATIONS.map(registration => registration.runtime));
    resetCompiledDataPlaneForTesting();
    resetModelsCatalogRegistryForTesting();
  },
  refreshUpstreamModels: refreshModels,
});

afterEach(() => {
  pluginManager.resetForTesting();
  resetPluginServerLoaderForTesting();
  resetModelsCatalogRegistryForTesting();
});

describe('modelsCatalog plugin end-to-end with Workers-style lazy leases', () => {
  test('lazily activates only modelsCatalog plugins on model-discovery routes and restores unfiltered responses on deactivation', async () => {
    const loadedPluginIds: string[] = [];
    const loader: PluginServerLoader = {
      loadServerModule: async ({ pluginId }) => {
        loadedPluginIds.push(pluginId);
        if (pluginId === 'acme.catalog-plugin') {
          return {
            setup(rawCtx) {
              const ctx = rawCtx as ModelsCatalogSetupContext;
              ctx.registerModelsFilter('acme.catalog-plugin:hide-beta', models =>
                models.filter(model => model.id !== 'beta-model'));
              ctx.registerModelsFormatter('acme.catalog-plugin:minimal', {
                match: req => req.headers.get('x-discovery-profile') === 'minimal',
                format: catalog => Response.json({
                  profile: 'minimal',
                  ids: catalog.data.map(model => model.id),
                }),
              });
            },
          };
        }
        return { setup() {} };
      },
      evictServerModule: async () => {},
    };
    initPluginServerLoader(loader);

    const { repo, apiKey } = await harness.setupAppTest({ upstream: null });
    const fileStore = getFileStore();
    await repo.modelAliases.deleteAll();
    await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
      id: 'up_manual',
      name: 'Manual Custom',
      config: {
        baseUrl: 'https://manual.example.com',
        apiKey: 'sk-manual',
        endpoints: {},
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
      },
    }), {
      manualModels: [
        { upstreamModelId: 'stable-model', kind: 'generation', endpoints: { openaiChatCompletions: {} } },
        { upstreamModelId: 'beta-model', kind: 'generation', endpoints: { openaiChatCompletions: {} } },
      ],
    });

    const catalogManifest: PluginManifest = {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: 'acme.catalog-plugin',
      name: 'Acme Catalog',
      version: '1.0.0',
      hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
      contributions: {
        modelsCatalog: {
          filters: [{ id: 'acme.catalog-plugin:hide-beta' }],
          formatters: [{ id: 'acme.catalog-plugin:minimal' }],
        },
      },
      server: { entry: 'server/index.mjs' },
    };
    const upstreamOnlyManifest: PluginManifest = {
      schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
      id: 'acme.other-upstream',
      name: 'Acme Other Upstream',
      version: '1.0.0',
      hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
      contributions: {
        upstreams: [{ kind: 'acme.other-upstream:vendor', displayName: 'Vendor' }],
      },
      server: { entry: 'server/index.mjs' },
    };

    const installedCatalog = await pluginManager.installOrUpdate(
      makePluginArchive(catalogManifest),
      repo,
      fileStore,
    );
    expect(installedCatalog.report.serverStatus).toBe('standby');

    await pluginManager.installOrUpdate(makePluginArchive(upstreamOnlyManifest), repo, fileStore);
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Unauthenticated /v1/models fails auth before leasing any plugin.
    loadedPluginIds.length = 0;
    const unauth = await harness.requestApp('/v1/models', {});
    expect(unauth.status).toBe(401);
    expect(loadedPluginIds).toEqual([]);
    expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        // First authenticated /v1/models lazily activates ONLY acme.catalog-plugin.
        const defaultRes = await harness.requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': apiKey.key },
        });
        expect(defaultRes.status).toBe(200);
        expect(((await defaultRes.json()) as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual([
          'stable-model',
        ]);
        expect(loadedPluginIds).toEqual(['acme.catalog-plugin']);
        expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual(['acme.catalog-plugin']);

        // Custom formatter receives filtered catalog.
        const customRes = await harness.requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': apiKey.key, 'x-discovery-profile': 'minimal' },
        });
        expect(customRes.status).toBe(200);
        expect(await customRes.json()).toEqual({
          profile: 'minimal',
          ids: ['stable-model'],
        });

        // Single-model Gemini route also leases modelsCatalog plugins (even from cold state).
        pluginManager.resetForTesting();
        loadedPluginIds.length = 0;
        const hiddenGemini = await harness.requestAppWithWarmModels('/v1beta/models/beta-model', {
          headers: { 'x-api-key': apiKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(hiddenGemini.status).toBe(404);
        expect(loadedPluginIds).toEqual(['acme.catalog-plugin']);

        // Disabling the plugin deactivates its filter and formatter cleanly.
        await pluginManager.setEnabled('acme.catalog-plugin', false, repo, fileStore);
        expect(pluginManager.getActiveServerPluginIdsForTesting()).toEqual([]);

        const restored = await harness.requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': apiKey.key, 'x-discovery-profile': 'minimal' },
        });
        expect(restored.status).toBe(200);
        const restoredBody = await restored.json() as { object: string; data: Array<{ id: string }> };
        expect(restoredBody.object).toBe('list');
        expect(restoredBody.data.map(m => m.id)).toEqual(['beta-model', 'stable-model']);

        const restoredGemini = await harness.requestAppWithWarmModels('/v1beta/models/beta-model', {
          headers: { 'x-api-key': apiKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(restoredGemini.status).toBe(200);
      },
    );
  });
});
