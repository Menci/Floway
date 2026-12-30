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
import { requestApp, setupAppTest, testControlPlaneApp, testUpstreamRegistry } from '../test-utils/app.ts';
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
  type PluginControlRoutesVars,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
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
  new Hono<{ Variables: PluginControlRoutesVars }>()
    .get('/', c => c.json({ hit: 'root', version: versionTag, path: c.req.path, q: c.req.query('q') ?? null }))
    .get('/items', c => c.json({ hit: 'items', version: versionTag, username: c.get('auth').user.username }))
    .get('/inspect', c => {
      const auth = c.get('auth');
      const rawGet = c.get as (key: string) => unknown;
      const headers: Record<string, string> = {};
      c.req.raw.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return c.json({
        envIsUndefined: c.env === undefined,
        auth,
        authFrozen: Object.isFrozen(auth),
        userFrozen: Object.isFrozen(auth.user),
        authKeys: Object.keys(auth).sort(),
        userKeys: Object.keys(auth.user).sort(),
        rawVars: {
          user: rawGet('user') ?? null,
          apiKey: rawGet('apiKey') ?? null,
          sessionId: rawGet('sessionId') ?? null,
          authMethod: rawGet('authMethod') ?? null,
          clientSettings: rawGet('clientSettings') ?? null,
        },
        headers,
        query: Object.fromEntries(new URL(c.req.url).searchParams.entries()),
      });
    })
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
  test('enforces auth policies, sanitizes env/credentials/AuthVars, strips base paths, propagates errors, and invalidates caches on upgrade/disable/uninstall', async () => {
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

    const factoryCalls = new Map<string, number>();
    const loader: PluginServerLoader = {
      loadServerModule({ pluginId, source }) {
        const versionTag = source.includes('v2') ? 'v2' : 'v1';
        return Promise.resolve({
          setup(ctx) {
            if (pluginId === 'acme.no-routes') return;
            if (pluginId === 'acme.broken') throw new Error('broken plugin setup');
            (ctx as TestControlRoutesContext).registerControlRoutes(() => {
              factoryCalls.set(pluginId, (factoryCalls.get(pluginId) ?? 0) + 1);
              return createTestExtSubApp(versionTag);
            });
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
    expect(factoryCalls.get('acme.admin-ext')).toBe(1);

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
    expect(factoryCalls.get('acme.admin-ext')).toBe(1);

    // Inspect sanitization under `auth: 'admin'` with explicit Worker-style `env`,
    // every credential header, and `?key=` query parameter.
    const adminInspectRes = await testControlPlaneApp.fetch(
      new Request('http://localhost/api/plugins/acme.admin-ext/ext/inspect?key=secret-qp&trace=ok', {
        headers: {
          'x-floway-session': adminSession,
          'x-floway-admin-key': adminKey,
          authorization: 'Bearer secret-bearer',
          'proxy-authorization': 'Basic c2VjcmV0',
          'x-api-key': adminApiKey,
          'x-goog-api-key': 'goog-secret',
          'api-key': 'azure-secret',
          cookie: 'sid=super-secret',
          'x-trace-id': 'trace-admin-1',
        },
      }),
      { SECRET_BINDING: 'must-not-leak', ADMIN_KEY: adminKey },
    );
    expect(adminInspectRes.status).toBe(200);
    expect(await adminInspectRes.json()).toEqual({
      envIsUndefined: true,
      auth: {
        user: { id: 1, username: 'admin', email: null, isAdmin: true },
        authMethod: 'session',
        apiKeyId: null,
      },
      authFrozen: true,
      userFrozen: true,
      authKeys: ['apiKeyId', 'authMethod', 'user'],
      userKeys: ['email', 'id', 'isAdmin', 'username'],
      rawVars: {
        user: null,
        apiKey: null,
        sessionId: null,
        authMethod: null,
        clientSettings: null,
      },
      headers: { 'x-trace-id': 'trace-admin-1' },
      query: { trace: 'ok' },
    });

    // Inspect sanitization under `auth: 'admin'` with `x-floway-admin-key`.
    const adminKeyInspectRes = await requestApp('/api/plugins/acme.admin-ext/ext/inspect', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(adminKeyInspectRes.status).toBe(200);
    expect(await adminKeyInspectRes.json()).toMatchObject({
      envIsUndefined: true,
      auth: {
        user: { id: 1, username: 'admin', email: null, isAdmin: true },
        authMethod: 'admin-key',
        apiKeyId: null,
      },
      headers: {},
    });

    // Inspect sanitization under `auth: 'authenticated'` with non-admin session & API key via `?key=`.
    const nonAdminInspectRes = await requestApp('/api/plugins/acme.user-ext/ext/inspect?keep=1&key=drop-me', {
      headers: {
        'x-floway-session': nonAdminSession,
        cookie: 'session=secret',
        'x-trace-id': 'trace-user-1',
      },
    });
    expect(nonAdminInspectRes.status).toBe(200);
    expect(await nonAdminInspectRes.json()).toEqual({
      envIsUndefined: true,
      auth: {
        user: { id: 2, username: 'tester', email: null, isAdmin: false },
        authMethod: 'session',
        apiKeyId: null,
      },
      authFrozen: true,
      userFrozen: true,
      authKeys: ['apiKeyId', 'authMethod', 'user'],
      userKeys: ['email', 'id', 'isAdmin', 'username'],
      rawVars: {
        user: null,
        apiKey: null,
        sessionId: null,
        authMethod: null,
        clientSettings: null,
      },
      headers: { 'x-trace-id': 'trace-user-1' },
      query: { keep: '1' },
    });

    const userKeyQueryRes = await testControlPlaneApp.fetch(
      new Request(`http://localhost/api/plugins/acme.user-ext/ext/inspect?key=${encodeURIComponent(userApiKey)}&view=summary`, {
        headers: { 'x-trace-id': 'trace-key-1' },
      }),
      { SECRET_BINDING: 'must-not-leak' },
    );
    expect(userKeyQueryRes.status).toBe(200);
    expect(await userKeyQueryRes.json()).toEqual({
      envIsUndefined: true,
      auth: {
        user: { id: 2, username: 'tester', email: null, isAdmin: false },
        authMethod: 'api-key',
        apiKeyId: 'key_user_ext',
      },
      authFrozen: true,
      userFrozen: true,
      authKeys: ['apiKeyId', 'authMethod', 'user'],
      userKeys: ['email', 'id', 'isAdmin', 'username'],
      rawVars: {
        user: null,
        apiKey: null,
        sessionId: null,
        authMethod: null,
        clientSettings: null,
      },
      headers: { 'x-trace-id': 'trace-key-1' },
      query: { view: 'summary' },
    });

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
    expect(factoryCalls.get('acme.admin-ext')).toBe(2);
    const upgradedRes = await requestApp('/api/plugins/acme.admin-ext/ext/items', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(upgradedRes.status).toBe(200);
    expect(await upgradedRes.json()).toEqual({ hit: 'items', version: 'v2', username: 'admin' });
    expect(factoryCalls.get('acme.admin-ext')).toBe(2);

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

  test('in lazy mode with maxActiveServerPlugins: 1, enforces auth pre-lease, invokes factory once per activation, evicts LRU, re-activates cleanly, and re-checks auth upgrade TOCTOU inside lease', async () => {
    const lazyControlRoutesRegistry = createPluginControlRoutesRegistry();
    const lazyManager = new PluginManager(
      [new ControlRoutesPluginDriver(lazyControlRoutesRegistry)],
      {
        hostImport: createHostImport({}),
        activationMode: 'lazy',
        maxActiveServerPlugins: 1,
      },
    );
    const lazyHarness = createAppTestHarness({
      app: createControlPlaneApp(testUpstreamRegistry, lazyManager, lazyControlRoutesRegistry),
      installDefaultMocks: false,
      onReset: () => {
        lazyManager.resetForTesting();
      },
    });

    const loadedIds: string[] = [];
    const factoryCalls = new Map<string, number>();
    const loadSpy = vi.fn<PluginServerLoader['loadServerModule']>(({ pluginId }) => {
      loadedIds.push(pluginId);
      return Promise.resolve({
        setup(ctx) {
          (ctx as TestControlRoutesContext).registerControlRoutes(() => {
            factoryCalls.set(pluginId, (factoryCalls.get(pluginId) ?? 0) + 1);
            return new Hono<{ Variables: PluginControlRoutesVars }>().get('/who', c =>
              c.json({ pluginId, user: c.get('auth').user.username }));
          });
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
    expect((await install(makeControlRoutesArchive('lazy.beta', { auth: 'authenticated' }))).status).toBe(201);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Lazy install invokes loadServerModule during preflight without activating the plugin.
    loadedIds.length = 0;
    factoryCalls.clear();
    loadSpy.mockClear();

    const nonAdminRes = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    expect(nonAdminRes.status).toBe(403);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual([]);

    // Activate alpha -> single factory() call across activation and warm hit.
    const alphaRes1 = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(alphaRes1.status).toBe(200);
    expect(await alphaRes1.json()).toEqual({ pluginId: 'lazy.alpha', user: 'admin' });
    expect(loadedIds).toEqual(['lazy.alpha']);
    expect(factoryCalls.get('lazy.alpha')).toBe(1);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual(['lazy.alpha']);

    const alphaRes2 = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(alphaRes2.status).toBe(200);
    expect(factoryCalls.get('lazy.alpha')).toBe(1);

    // Activate beta -> LRU evicts alpha because maxActiveServerPlugins === 1.
    const betaRes = await lazyHarness.requestApp('/api/plugins/lazy.beta/ext/who', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    expect(betaRes.status).toBe(200);
    expect(await betaRes.json()).toEqual({ pluginId: 'lazy.beta', user: 'tester' });
    expect(factoryCalls.get('lazy.beta')).toBe(1);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual(['lazy.beta']);
    expect(lazyControlRoutesRegistry.get('lazy.alpha')).toBeUndefined();
    expect(lazyControlRoutesRegistry.get('lazy.beta')).toBeDefined();

    // Re-activate alpha -> evicts beta and re-instantiates alpha once cleanly.
    const alphaRes3 = await lazyHarness.requestApp('/api/plugins/lazy.alpha/ext/who', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(alphaRes3.status).toBe(200);
    expect(await alphaRes3.json()).toEqual({ pluginId: 'lazy.alpha', user: 'admin' });
    expect(factoryCalls.get('lazy.alpha')).toBe(2);
    expect(lazyManager.getActiveServerPluginIdsForTesting()).toEqual(['lazy.alpha']);
    expect(lazyControlRoutesRegistry.get('lazy.beta')).toBeUndefined();

    // Simulate an `authenticated -> admin` upgrade racing between pre-lease
    // `getEnabledManifest()` and `withPluginLease()` activation.
    let betaHandlerCalled = false;
    let betaV2Activated = false;
    const origGetEnabledManifest = lazyManager.getEnabledManifest.bind(lazyManager);
    const manifestSpy = vi.spyOn(lazyManager, 'getEnabledManifest').mockImplementationOnce(async (id, r) => {
      const m = await origGetEnabledManifest(id, r);
      expect(id).toBe('lazy.beta');
      const upgraded = await install(makeControlRoutesArchive('lazy.beta', { version: '2.0.0', auth: 'admin', tag: 'v2' }));
      expect(upgraded.status).toBe(200);
      loadSpy.mockImplementationOnce(({ pluginId }) => Promise.resolve({
        setup(ctx) {
          betaV2Activated = true;
          (ctx as TestControlRoutesContext).registerControlRoutes(() =>
            new Hono().get('/who', c => {
              betaHandlerCalled = true;
              return c.json({ pluginId });
            }));
        },
      }));
      return m;
    });

    const raceRes = await lazyHarness.requestApp('/api/plugins/lazy.beta/ext/who', {
      headers: { 'x-floway-session': nonAdminSession },
    });
    manifestSpy.mockRestore();
    expect(betaV2Activated).toBe(true);
    expect(raceRes.status).toBe(403);
    expect(betaHandlerCalled).toBe(false);

    lazyManager.resetForTesting();
  });
});
