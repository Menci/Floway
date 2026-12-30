import { crc32 } from 'node:zlib';

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  ControlRoutesPluginDriver,
  createControlPlaneApp,
  createPluginControlRoutesRegistry,
} from '../../src/index.ts';
import type { PluginControlRoutesFactory } from '../../src/plugins/control-routes-driver.ts';
import { requestApp, setupAppTest, testUpstreamRegistry } from '../test-utils/app.ts';
import {
  initPluginServerLoader,
  PluginManager,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
} from '@floway-dev/gateway-plugins';
import {
  createHostImport,
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { userFromContext, type AuthVars } from '@floway-dev/gateway-runtime';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';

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

interface TestControlRoutesContext extends PluginServerContext {
  readonly registerControlRoutes: (factory: PluginControlRoutesFactory) => void;
}

const makeControlRoutesArchive = (
  id: string,
  options: {
    readonly version?: string;
    readonly auth?: 'admin' | 'authenticated';
    readonly omitControlRoutes?: boolean;
    readonly tag?: string;
  } = {},
): Uint8Array => {
  const manifest = {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    id,
    name: id,
    version: options.version ?? '1.0.0',
    hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
    contributions: options.omitControlRoutes
      ? {}
      : { controlRoutes: options.auth !== undefined ? { auth: options.auth } : {} },
    server: { entry: 'server/index.mjs' },
  };
  return buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': `export default () => ({ setup() { /* ${options.tag ?? 'v1'} */ } });`,
  });
};

const createTestExtSubApp = (versionTag: string) =>
  new Hono<{ Variables: AuthVars }>()
    .get('/', c => c.json({ hit: 'root', version: versionTag, path: c.req.path, q: c.req.query('q') ?? null }))
    .get('/items', c => c.json({ hit: 'items', version: versionTag, username: userFromContext(c).username }))
    .get('/assets/:name', c => c.json({ hit: 'asset', name: c.req.param('name') }))
    .post('/echo', async c => c.json({ hit: 'echo', version: versionTag, body: await c.req.json() }))
    .get('/http-error', () => {
      throw new HTTPException(422, { message: 'custom validation error' });
    })
    .get('/crash', () => {
      throw new Error('ext route boom');
    })
    .get('/:id', c => c.json({ hit: 'param', id: c.req.param('id') }));

afterEach(() => {
  resetPluginServerLoaderForTesting();
});

describe('/api/plugins/:id/ext/* control-plane extension routes', () => {
  test('enforces auth policies, strips base paths without param/asset collisions, propagates errors, and invalidates caches on upgrade/disable/uninstall', async () => {
    const { repo, adminSession, adminKey } = await setupAppTest({ upstream: null });

    const nonAdminSession = (await repo.sessions.create(2, null)).id;
    const adminApiKey = 'raw_admin_ext_key';
    await repo.apiKeys.save({
      id: 'key_admin_ext',
      userId: 1,
      name: 'Admin Ext Key',
      key: adminApiKey,
      serverSecret: '22'.repeat(32),
      createdAt: '2026-03-15T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    });
    const userApiKey = 'raw_user_ext_key';
    await repo.apiKeys.save({
      id: 'key_user_ext',
      userId: 2,
      name: 'User Ext Key',
      key: userApiKey,
      serverSecret: '33'.repeat(32),
      createdAt: '2026-03-15T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    });

    const loader: PluginServerLoader = {
      loadServerModule({ pluginId, source }) {
        const versionTag = source.includes('v2') ? 'v2' : 'v1';
        return Promise.resolve({
          setup(ctx) {
            if (pluginId === 'acme.no-routes') return;
            if (pluginId === 'acme.broken') throw new Error('broken plugin setup');
            (ctx as TestControlRoutesContext).registerControlRoutes(() => createTestExtSubApp(versionTag));
          },
        });
      },
      evictServerModule() {},
    };
    initPluginServerLoader(loader);

    const install = async (bytes: Uint8Array) =>
      await requestApp('/api/plugins', {
        method: 'POST',
        headers: {
          'x-floway-session': adminSession,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(bytes),
      });

    expect((await install(makeControlRoutesArchive('acme.admin-ext'))).status).toBe(201);
    expect((await install(makeControlRoutesArchive('acme.user-ext', { auth: 'authenticated' }))).status).toBe(201);
    expect((await install(makeControlRoutesArchive('acme.no-routes', { omitControlRoutes: true }))).status).toBe(201);
    expect((await install(makeControlRoutesArchive('acme.broken'))).status).toBe(201);

    expect((await requestApp('/api/plugins/acme.admin-ext/ext/items', {})).status).toBe(401);

    expect((await requestApp('/api/plugins/missing.plugin/ext/items', {
      headers: { 'x-floway-session': adminSession },
    })).status).toBe(404);
    expect((await requestApp('/api/plugins/Bad_ID/ext/items', {
      headers: { 'x-floway-session': adminSession },
    })).status).toBe(404);
    expect((await requestApp('/api/plugins/acme.no-routes/ext/items', {
      headers: { 'x-floway-session': adminSession },
    })).status).toBe(404);

    expect((await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-session': nonAdminSession },
    })).status).toBe(403);
    expect((await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-api-key': adminApiKey },
    })).status).toBe(403);

    const adminSessionRes = await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(adminSessionRes.status).toBe(200);
    expect(await adminSessionRes.json()).toEqual({ hit: 'items', version: 'v1', username: 'admin' });

    const adminKeyRes = await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(adminKeyRes.status).toBe(200);
    expect(await adminKeyRes.json()).toEqual({ hit: 'items', version: 'v1', username: 'admin' });

    const nonAdminRes = await requestApp('/api/plugins/acme.user-ext/ext/items', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    expect(nonAdminRes.status).toBe(200);
    expect(await nonAdminRes.json()).toEqual({ hit: 'items', version: 'v1', username: 'tester' });

    const userKeyRes = await requestApp('/api/plugins/acme.user-ext/ext/items', {
      headers: { 'x-api-key': userApiKey },
    });
    expect(userKeyRes.status).toBe(200);
    expect(await userKeyRes.json()).toEqual({ hit: 'items', version: 'v1', username: 'tester' });

    const rootRes = await requestApp('/api/plugins/acme.admin-ext/ext?q=bare', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(rootRes.status).toBe(200);
    expect(await rootRes.json()).toEqual({ hit: 'root', version: 'v1', path: '/', q: 'bare' });

    const trailingSlashRes = await requestApp('/api/plugins/acme.admin-ext/ext/?q=slash', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(trailingSlashRes.status).toBe(200);
    expect(await trailingSlashRes.json()).toEqual({ hit: 'root', version: 'v1', path: '/', q: 'slash' });

    const encodedExtRes = await requestApp('/api/plugins/acme.admin-ext/%65xt/items', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(encodedExtRes.status).toBe(200);
    expect(await encodedExtRes.json()).toEqual({ hit: 'items', version: 'v1', username: 'admin' });

    const assetPathRes = await requestApp('/api/plugins/acme.admin-ext/ext/assets/logo.svg', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(assetPathRes.status).toBe(200);
    expect(await assetPathRes.json()).toEqual({ hit: 'asset', name: 'logo.svg' });

    const paramCollisionRes = await requestApp('/api/plugins/acme.admin-ext/ext/item-42', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(paramCollisionRes.status).toBe(200);
    expect(await paramCollisionRes.json()).toEqual({ hit: 'param', id: 'item-42' });

    const echoRes = await requestApp('/api/plugins/acme.admin-ext/ext/echo', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(echoRes.status).toBe(200);
    expect(await echoRes.json()).toEqual({ hit: 'echo', version: 'v1', body: { hello: 'world' } });

    const httpErrRes = await requestApp('/api/plugins/acme.admin-ext/ext/http-error', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(httpErrRes.status).toBe(422);
    expect(await httpErrRes.json()).toEqual({ error: 'custom validation error' });

    const crashRes = await requestApp('/api/plugins/acme.admin-ext/ext/crash', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(crashRes.status).toBe(500);
    const crashBody = (await crashRes.json()) as { error: { type: string; message: string; stack?: string } };
    expect(crashBody.error.type).toBe('internal_error');
    expect(crashBody.error.message).toBe('ext route boom');
    expect(crashBody.error.stack).toContain('ext route boom');

    const brokenRes = await requestApp('/api/plugins/acme.broken/ext/items', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(brokenRes.status).toBe(503);

    expect((await install(makeControlRoutesArchive('acme.admin-ext', { version: '2.0.0', tag: 'v2' }))).status).toBe(200);
    const upgradedRes = await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(upgradedRes.status).toBe(200);
    expect(await upgradedRes.json()).toEqual({ hit: 'items', version: 'v2', username: 'admin' });

    expect((await requestApp('/api/plugins/acme.admin-ext', {
      method: 'PATCH',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: false }),
    })).status).toBe(200);
    expect((await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-session': adminSession },
    })).status).toBe(404);

    expect((await requestApp('/api/plugins/acme.user-ext', {
      method: 'DELETE',
      headers: { 'x-floway-session': adminSession },
    })).status).toBe(200);
    expect((await requestApp('/api/plugins/acme.user-ext/ext/items', {
      headers: { 'x-floway-session': nonAdminSession },
    })).status).toBe(404);
  });

  test('in lazy mode, enforces auth BEFORE activating plugin and leases only the requested plugin', async () => {
    const lazyControlRoutesRegistry = createPluginControlRoutesRegistry();
    const lazyManager = new PluginManager(
      [new ControlRoutesPluginDriver(lazyControlRoutesRegistry)],
      { hostImport: createHostImport({}), activationMode: 'lazy' },
    );
    const lazyHarness = createAppTestHarness({
      app: createControlPlaneApp(testUpstreamRegistry, lazyManager, lazyControlRoutesRegistry),
      installDefaultMocks: false,
      onReset: () => {
        lazyManager.resetForTesting();
      },
    });

    const loadedIds: string[] = [];
    const loadSpy = vi.fn<PluginServerLoader['loadServerModule']>(({ pluginId }) => {
      loadedIds.push(pluginId);
      return Promise.resolve({
        setup(ctx) {
          (ctx as TestControlRoutesContext).registerControlRoutes(
            () => new Hono().get('/who', c => c.json({ pluginId })),
          );
        },
      });
    });
    initPluginServerLoader({ loadServerModule: loadSpy, evictServerModule() {} });

    const { repo, adminSession } = await lazyHarness.setupAppTest({ upstream: null });
    const nonAdminSession = (await repo.sessions.create(2, null)).id;

    const install = (bytes: Uint8Array) =>
      lazyHarness.requestApp('/api/plugins', {
        method: 'POST',
        headers: {
          'x-floway-session': adminSession,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(bytes),
      });

    expect((await install(makeControlRoutesArchive('lazy.alpha'))).status).toBe(201);
    expect((await install(makeControlRoutesArchive('lazy.beta'))).status).toBe(201);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Lazy install invokes loadServerModule during preflight without activating the plugin.
    loadedIds.length = 0;
    loadSpy.mockClear();

    const nonAdminRes = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    expect(nonAdminRes.status).toBe(403);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    const alphaRes = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(alphaRes.status).toBe(200);
    expect(await alphaRes.json()).toEqual({ pluginId: 'lazy.alpha' });
    expect(loadedIds).toEqual(['lazy.alpha']);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual(['lazy.alpha']);
    expect(lazyControlRoutesRegistry.get('lazy.alpha')).toBeDefined();
    expect(lazyControlRoutesRegistry.get('lazy.beta')).toBeUndefined();

    lazyManager.resetForTesting();
  });
});
