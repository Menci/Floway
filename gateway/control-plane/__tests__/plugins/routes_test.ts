import { crc32 } from 'node:zlib';

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { MOCKED_FETCH_EGRESS, requestApp, setupAppTest } from '../test-utils/app.ts';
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
  type PluginRuntimeReport,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { userFromContext, type AuthVars } from '@floway-dev/gateway-runtime';
import type { UpstreamRecord } from '@floway-dev/upstream';
import { createMockUpstreamRegistration } from '@floway-dev/upstream/testing';
import {
  defineUpstreamControlPlaneRegistration,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintUpstreamRecordBase,
  type DashboardUpstreamRecordBase,
  type SerializedUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';

const utf8 = new TextEncoder();

// Minimal STORE-mode ZIP archive builder so control-plane tests stay free of
// extra ZIP dependencies while producing spec-compliant `.flwplg` archives.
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

  const totalSize = offset + centralSize + 22;
  const output = new Uint8Array(totalSize);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, new Uint8Array(eocd)]) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return output;
};

const makePluginRegistration = (kind: string, versionTag: string): AnyUpstreamControlPlaneRegistration => {
  type Shape = DashboardUpstreamRecordBase & {
    kind: string;
    config: { baseUrl: string; secretSet?: boolean; secret?: string };
    state: { token?: string } | null;
  };
  return defineUpstreamControlPlaneRegistration<Shape>()({
    kind,
    runtime: createMockUpstreamRegistration({ kind, catalogMode: 'remote' }),
    createBodyFields: {
      config: z.object({
        baseUrl: z.string().min(1),
        secret: z.string().optional(),
      }),
    },
    normalizeConfig: (record: UpstreamRecord) => record.config,
    serializeRedacted: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => {
      const cfg = record.config as { baseUrl?: string; secret?: string };
      return {
        ...base,
        kind,
        config: { baseUrl: cfg.baseUrl ?? '', secretSet: Boolean(cfg.secret) },
        state: null,
      };
    },
    serializeFull: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => {
      const cfg = record.config as { baseUrl?: string; secret?: string };
      return {
        ...base,
        kind,
        config: { baseUrl: cfg.baseUrl ?? '', secret: cfg.secret ?? '' },
        state: (record.state as { token?: string } | null) ?? null,
      };
    },
    serializeBlueprint: (base: BlueprintUpstreamRecordBase) => ({
      ...base,
      kind,
      config: { baseUrl: 'https://acme.example.com', secret: '' },
      state: null,
    }),
    createRoutes: () =>
      new Hono<{ Variables: AuthVars }>()
        .post('/echo', async c => {
          const user = userFromContext(c);
          const body = await c.req.json() as { msg?: string };
          return c.json({ ok: true, version: versionTag, username: user.username, msg: body.msg ?? null });
        })
        .post('/explicit-not-found', c => c.json({ error: 'plugin domain not found' }, 404))
        .post('/crash', () => {
          throw new Error('plugin action boom');
        }),
  });
};

const TEST_PLUGIN_ID = 'acme.plugin';
const TEST_UPSTREAM_KIND = `${TEST_PLUGIN_ID}:acme`;

const makeManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: TEST_PLUGIN_ID,
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: {
    upstreams: [{ kind: TEST_UPSTREAM_KIND, displayName: 'Acme' }],
  },
  server: { entry: 'server/index.mjs' },
  web: {
    entry: 'web/index.mjs',
    styles: ['web/my styles.css'],
    locales: { en: 'web/locales/en.json' },
  },
  ...overrides,
});

const packPlugin = (manifest: PluginManifest, versionTag = 'v1'): Uint8Array =>
  buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': `export default () => ({ setup() { /* ${versionTag} */ } });`,
    'web/index.mjs': `export default () => ({ version: ${JSON.stringify(versionTag)} });`,
    'web/my styles.css': `.acme { content: "${versionTag}"; }`,
    'web/locales/en.json': JSON.stringify({ title: `Acme ${versionTag}` }),
  });

interface TestUpstreamPluginContext extends PluginBaseContext {
  readonly registerUpstream: (registration: AnyUpstreamControlPlaneRegistration) => void;
}

const installTestLoader = (): void => {
  const loader: PluginServerLoader = {
    loadServerModule({ source }) {
      const versionTag = source.includes('v2') ? 'v2' : 'v1';
      return Promise.resolve({
        setup(ctx) {
          (ctx as TestUpstreamPluginContext).registerUpstream(makePluginRegistration(TEST_UPSTREAM_KIND, versionTag));
        },
      });
    },
    evictServerModule() {},
  };
  initPluginServerLoader(loader);
};

afterEach(() => {
  resetPluginServerLoaderForTesting();
});

describe('/api/plugins control-plane routes & degraded upstream lifecycle', () => {
  test('enforces direct admin auth (session / x-floway-admin-key allowed; admin API key & non-admin rejected 403)', async () => {
    const { repo, adminSession, adminKey } = await setupAppTest({ upstream: null });

    const nonAdminSession = (await repo.sessions.create(2, null)).id;
    const adminApiKey = 'raw_admin_api_key_secret';
    await repo.apiKeys.save({
      id: 'key_admin_1',
      userId: 1,
      name: 'Admin Key',
      key: adminApiKey,
      serverSecret: '11'.repeat(32),
      createdAt: '2026-03-15T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    });

    expect((await requestApp('/api/plugins/web-runtime', {})).status).toBe(401);

    expect((await requestApp('/api/plugins/web-runtime', {
      headers: { 'x-floway-session': nonAdminSession },
    })).status).toBe(200);
    expect((await requestApp('/api/plugins', {
      headers: { 'x-floway-session': nonAdminSession },
    })).status).toBe(403);
    expect((await requestApp('/api/plugins', {
      method: 'POST',
      headers: { 'x-floway-session': nonAdminSession, 'content-type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3]),
    })).status).toBe(403);

    const apiKeyAdminList = await requestApp('/api/plugins', {
      headers: { 'x-api-key': adminApiKey },
    });
    expect(apiKeyAdminList.status).toBe(403);

    const sessionList = await requestApp('/api/plugins', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(sessionList.status).toBe(200);
    expect(await sessionList.json()).toEqual({ plugins: [] });

    const adminKeyList = await requestApp('/api/plugins', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(adminKeyList.status).toBe(200);
  });

  test('supports plugin validate/install/upgrade, web asset serving, dynamic upstream CRUD/actions, degraded state, models-only 409 precedence, and uninstall', async () => {
    const { repo, adminSession } = await setupAppTest({ upstream: null });
    installTestLoader();

    const archiveV1 = packPlugin(makeManifest({ version: '1.0.0' }), 'v1');

    const validateRes = await requestApp('/api/plugins/validate', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(archiveV1),
    });
    expect(validateRes.status).toBe(200);
    const validated = (await validateRes.json()) as PluginRuntimeReport;
    expect(validated.id).toBe(TEST_PLUGIN_ID);
    expect(validated.status).toBe('active');

    const installRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(archiveV1),
    });
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as PluginRuntimeReport;
    expect(installed.id).toBe(TEST_PLUGIN_ID);
    expect(installed.status).toBe('active');

    const downloadRes = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}/archive`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(downloadRes.headers.get('content-disposition')).toBe(`attachment; filename="${TEST_PLUGIN_ID}-1.0.0.flwplg"`);
    expect(new Uint8Array(await downloadRes.arrayBuffer())).toEqual(archiveV1);

    const missingArchiveRes = await requestApp('/api/plugins/nonexistent/archive', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(missingArchiveRes.status).toBe(404);

    const webRuntimeRes = await requestApp('/api/plugins/web-runtime', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(webRuntimeRes.status).toBe(200);
    const webRuntime = (await webRuntimeRes.json()) as PluginWebRuntimeResponse;
    expect(webRuntime.plugins).toHaveLength(1);
    expect(webRuntime.plugins[0]!.serverStatus).toBe('active');
    const entryUrl = webRuntime.plugins[0]!.entryUrl!;
    const assetRes = await requestApp(entryUrl, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('text/javascript');
    expect(assetRes.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(await assetRes.text()).toContain('"v1"');

    const styleUrl = webRuntime.plugins[0]!.styleUrls[0]!;
    expect(styleUrl).toBe(`/api/plugins/${TEST_PLUGIN_ID}/${installed.sha256}/assets/web/my%20styles.css`);
    const styleRes = await requestApp(styleUrl, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(styleRes.status).toBe(200);
    expect(styleRes.headers.get('content-type')).toContain('text/css');
    expect(await styleRes.text()).toContain('"v1"');

    const encodedSlashRes = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}/${installed.sha256}/assets/web%2Findex.mjs`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(encodedSlashRes.status).toBe(404);

    const emptySegmentRes = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}/${installed.sha256}/assets/web//index.mjs`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(emptySegmentRes.status).toBe(404);

    const serverLeakRes = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}/${installed.sha256}/assets/server/index.mjs`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(serverLeakRes.status).toBe(404);

    const createUpstreamRes = await requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({
        kind: TEST_UPSTREAM_KIND,
        name: 'Acme Prod',
        hue: 180,
        config: { baseUrl: 'https://acme.example.com', secret: 'top-secret' },
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
      }),
    });
    expect(createUpstreamRes.status).toBe(201);
    const createdUpstream = (await createUpstreamRes.json()) as { id: string; kind: string; config: { secretSet: boolean } };
    expect(createdUpstream.kind).toBe(TEST_UPSTREAM_KIND);
    expect(createdUpstream.config.secretSet).toBe(true);

    // Seed runtime state so degraded GET /api/upstreams verifies non-null state redaction.
    const storedBeforeDisable = (await repo.upstreams.getById(createdUpstream.id))!;
    await repo.upstreams.replace({
      previous: storedBeforeDisable,
      upstream: { ...storedBeforeDisable, state: { token: 'persisted-oauth-token' } },
      replaceState: true,
    });

    // Both literal `:` and percent-encoded `%3A` paths must dispatch into namespaced plugin routes.
    const echoRes = await requestApp(`/api/upstreams/${TEST_UPSTREAM_KIND}/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ msg: 'hello' }),
    });
    expect(echoRes.status).toBe(200);
    expect(await echoRes.json()).toEqual({ ok: true, version: 'v1', username: 'admin', msg: 'hello' });

    const encodedEchoRes = await requestApp(`/api/upstreams/${encodeURIComponent(TEST_UPSTREAM_KIND)}/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ msg: 'encoded' }),
    });
    expect(encodedEchoRes.status).toBe(200);
    expect(await encodedEchoRes.json()).toEqual({ ok: true, version: 'v1', username: 'admin', msg: 'encoded' });

    const plugin404Res = await requestApp(`/api/upstreams/${TEST_UPSTREAM_KIND}/explicit-not-found`, {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    expect(plugin404Res.status).toBe(404);
    expect(await plugin404Res.json()).toEqual({ error: 'plugin domain not found' });

    const crashRes = await requestApp(`/api/upstreams/${TEST_UPSTREAM_KIND}/crash`, {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    expect(crashRes.status).toBe(500);
    const crashBody = (await crashRes.json()) as { error: { type: string; message: string } };
    expect(crashBody.error.type).toBe('internal_error');
    expect(crashBody.error.message).toBe('plugin action boom');

    // Unmatched `/api/upstreams/:kind/*` falls through to downstream routes and
    // preserves downstream HTTPExceptions.
    const conflictSpy = vi.spyOn(repo.upstreams, 'getById').mockRejectedValueOnce(
      new HTTPException(409, { message: 'Upstream acme changed concurrently' }),
    );
    try {
      const fallthroughRes = await requestApp(`/api/upstreams/${TEST_UPSTREAM_KIND}/list-models`, {
        method: 'POST',
        headers: { 'x-floway-session': adminSession },
      });
      expect(fallthroughRes.status).toBe(409);
      expect(await fallthroughRes.json()).toEqual({ error: 'Upstream acme changed concurrently' });
    } finally {
      conflictSpy.mockRestore();
    }

    const archiveV2 = packPlugin(makeManifest({ version: '2.0.0' }), 'v2');
    const upgradeRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(archiveV2),
    });
    expect(upgradeRes.status).toBe(200);
    expect(((await upgradeRes.json()) as PluginRuntimeReport).version).toBe('2.0.0');

    const echoV2Res = await requestApp(`/api/upstreams/${TEST_UPSTREAM_KIND}/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ msg: 'after-upgrade' }),
    });
    expect(echoV2Res.status).toBe(200);
    expect(await echoV2Res.json()).toEqual({ ok: true, version: 'v2', username: 'admin', msg: 'after-upgrade' });

    const disableRes = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(((await disableRes.json()) as PluginRuntimeReport).status).toBe('disabled');

    const degradedListRes = await requestApp('/api/upstreams', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(degradedListRes.status).toBe(200);
    const degradedList = (await degradedListRes.json()) as Array<{
      id: string;
      kind: string;
      pluginUnavailable?: boolean;
      config: Record<string, unknown>;
      state: unknown;
      modelsCache: { fetchedAt: number | null; lastError: unknown; modelCount: number | null };
    }>;
    expect(degradedList).toHaveLength(1);
    expect(degradedList[0]!.pluginUnavailable).toBe(true);
    expect(degradedList[0]!.config).toEqual({});
    expect(degradedList[0]!.state).toBeNull();
    expect(degradedList[0]!.modelsCache).toEqual({ fetchedAt: null, lastError: null, modelCount: null });

    const degradedGetRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(degradedGetRes.status).toBe(200);
    const degradedSingle = (await degradedGetRes.json()) as {
      pluginUnavailable?: boolean;
      cachedModels: unknown[];
      config: Record<string, unknown>;
    };
    expect(degradedSingle.pluginUnavailable).toBe(true);
    expect(degradedSingle.cachedModels).toEqual([]);
    expect(degradedSingle.config).toEqual({ baseUrl: 'https://acme.example.com', secret: 'top-secret' });

    // Models-only user editing manual_models while the plugin is unavailable
    // receives 409 because the unavailability check precedes edit-level authorization.
    const modelsOnlySession = (await repo.sessions.create(2, null)).id;
    await repo.accessRecords.save({
      principal: { kind: 'user', id: 2 },
      scope: { kind: 'upstream', upstreamId: createdUpstream.id },
      sortOrder: 0,
      values: { 'Upstream.Edit': 'models' },
    });
    const modelsOnlyPatchRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': modelsOnlySession,
      },
      body: JSON.stringify({ manual_models: [] }),
    });
    expect(modelsOnlyPatchRes.status).toBe(409);

    const patchMetaRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ enabled: false, name: 'Acme Offline' }),
    });
    expect(patchMetaRes.status).toBe(200);
    expect(((await patchMetaRes.json()) as { name: string; enabled: boolean }).name).toBe('Acme Offline');

    const patchConfigRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ config: { baseUrl: 'https://blocked.example.com' } }),
    });
    expect(patchConfigRes.status).toBe(409);

    const listModelsRes = await requestApp(`/api/upstreams/${createdUpstream.id}/list-models`, {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    expect(listModelsRes.status).toBe(409);

    const blockedUninstall = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': adminSession },
    });
    expect(blockedUninstall.status).toBe(409);
    const blockedBody = (await blockedUninstall.json()) as {
      error: string;
      inUse: Array<{ contributionType: string; contributionId: string; resourceId: string }>;
    };
    expect(blockedBody.inUse).toHaveLength(1);
    expect(blockedBody.inUse[0]).toMatchObject({
      contributionType: 'upstream',
      contributionId: TEST_UPSTREAM_KIND,
      resourceId: createdUpstream.id,
    });

    const deleteUpstreamRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': adminSession },
    });
    expect(deleteUpstreamRes.status).toBe(200);

    const finalUninstall = await requestApp(`/api/plugins/${TEST_PLUGIN_ID}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': adminSession },
    });
    expect(finalUninstall.status).toBe(200);
    expect(await finalUninstall.json()).toEqual({ ok: true });
  });

  test('serves /api/plugins/sdk/* publicly without credentials, supports ETag 304 revalidation, and validates filenames', async () => {
    const sampleFilename = 'floway-plugin-sdk-1234abcd-deadbeef.tgz';
    const sampleMeta = {
      version: '0.0.0-1234abcd',
      commit: '1234abcd5678ef90',
      sha256: 'a'.repeat(64),
      filename: sampleFilename,
      hostContractEpoch: HOST_CONTRACT_EPOCH,
      generatedAt: '2026-12-18T00:00:00.000Z',
      sizeBytes: 4,
    };
    const sampleSkill = '# Floway Plugin Skill\n';
    // Exercise non-zero byteOffset subarray views (matching Node's pooled Buffer slabs).
    const pooled = new Uint8Array([0xff, 0xee, 0x1f, 0x8b, 0x08, 0x00, 0xdd]);
    const sampleTarball = pooled.subarray(2, 6);

    await setupAppTest({ upstream: null });
    expect((await requestApp('/api/plugins/sdk/meta.json', {})).status).toBe(404);
    expect((await requestApp('/api/plugins/sdk/skill.md', {})).status).toBe(404);
    expect((await requestApp(`/api/plugins/sdk/tarballs/${sampleFilename}`, {})).status).toBe(404);

    const assets = new Map<string, Uint8Array>([
      ['meta.json', utf8.encode(JSON.stringify(sampleMeta))],
      ['skill.md', utf8.encode(sampleSkill)],
      [`tarballs/${sampleFilename}`, sampleTarball],
    ]);
    await setupAppTest({
      upstream: null,
      pluginSdkAssets: {
        readAsset: async relPath => assets.get(relPath) ?? null,
      },
    });

    const metaRes = await requestApp('/api/plugins/sdk/meta.json', {});
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get('cache-control')).toBe('no-cache');
    expect(metaRes.headers.get('x-content-type-options')).toBe('nosniff');
    const metaEtag = metaRes.headers.get('etag');
    expect(metaEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await metaRes.json()).toEqual(sampleMeta);

    const meta304 = await requestApp('/api/plugins/sdk/meta.json', {
      headers: { 'if-none-match': metaEtag! },
    });
    expect(meta304.status).toBe(304);
    expect(meta304.headers.get('etag')).toBe(metaEtag);
    expect(meta304.headers.get('cache-control')).toBe('no-cache');
    expect(await meta304.text()).toBe('');

    const metaWeak304 = await requestApp('/api/plugins/sdk/meta.json', {
      headers: { 'if-none-match': `"other", W/${metaEtag!}` },
    });
    expect(metaWeak304.status).toBe(304);

    const metaMiss = await requestApp('/api/plugins/sdk/meta.json', {
      headers: { 'if-none-match': '"stale-etag"' },
    });
    expect(metaMiss.status).toBe(200);

    const skillRes = await requestApp('/api/plugins/sdk/skill.md', {});
    expect(skillRes.status).toBe(200);
    expect(skillRes.headers.get('content-type')).toContain('text/markdown');
    const skillEtag = skillRes.headers.get('etag');
    expect(skillEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(await skillRes.text()).toBe(sampleSkill);

    const skill304 = await requestApp('/api/plugins/sdk/skill.md', {
      headers: { 'if-none-match': skillEtag! },
    });
    expect(skill304.status).toBe(304);
    expect(skill304.headers.get('etag')).toBe(skillEtag);
    expect(await skill304.text()).toBe('');

    const skillStar304 = await requestApp('/api/plugins/sdk/skill.md', {
      headers: { 'if-none-match': '*' },
    });
    expect(skillStar304.status).toBe(304);

    const tarballRes = await requestApp(`/api/plugins/sdk/tarballs/${sampleFilename}`, {});
    expect(tarballRes.status).toBe(200);
    expect(tarballRes.headers.get('content-type')).toBe('application/gzip');
    expect(tarballRes.headers.get('content-disposition')).toBe(`attachment; filename="${sampleFilename}"`);
    expect(tarballRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(new Uint8Array(await tarballRes.arrayBuffer())).toEqual(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]));

    expect((await requestApp('/api/plugins/sdk/tarballs/evil.tgz', {})).status).toBe(400);
    expect((await requestApp('/api/plugins/sdk/tarballs/floway-plugin-sdk-ffffffff-00000000.tgz', {})).status).toBe(404);
  });

  test('returns 400 on empty plugin upload body and propagates body-read failures to error handler', async () => {
    const { adminSession } = await setupAppTest({ upstream: null });

    const emptyRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(0),
    });
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toEqual({ error: 'Plugin archive body is empty' });

    const readSpy = vi.spyOn(Request.prototype, 'arrayBuffer').mockRejectedValueOnce(
      new Error('upload stream aborted'),
    );
    try {
      const readErrorRes = await requestApp('/api/plugins/validate', {
        method: 'POST',
        headers: {
          'x-floway-session': adminSession,
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(readErrorRes.status).toBe(500);
      const body = (await readErrorRes.json()) as { error: { type: string; message: string } };
      expect(body.error.type).toBe('internal_error');
      expect(body.error.message).toBe('upload stream aborted');
    } finally {
      readSpy.mockRestore();
    }
  });
});
