import { crc32 } from 'node:zlib';

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { buildPluginWebAssetUrl, parsePluginWebAssetPath } from '../../src/plugins/routes.ts';
import { MOCKED_FETCH_EGRESS, requestApp, setupAppTest } from '../test-utils/app.ts';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
  type PluginServerLoader,
  type UpstreamServerPluginContext,
} from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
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

const makeManifest = (overrides: Partial<PluginManifest> = {}): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: {
    upstreams: [{ kind: 'acme', displayName: 'Acme' }],
  },
  server: { entry: 'server/index.mjs' },
  web: {
    entry: 'web/index.mjs',
    styles: ['web/styles.css'],
    locales: { en: 'web/locales/en.json' },
  },
  ...overrides,
});

const packPlugin = (manifest: PluginManifest, versionTag = 'v1'): Uint8Array =>
  buildZipArchive({
    'manifest.json': JSON.stringify(manifest),
    'server/index.mjs': `export default () => ({ setup() { /* ${versionTag} */ } });`,
    'web/index.mjs': `export default () => ({ version: ${JSON.stringify(versionTag)} });`,
    'web/styles.css': `.acme { content: "${versionTag}"; }`,
    'web/locales/en.json': JSON.stringify({ title: `Acme ${versionTag}` }),
  });

const installTestLoader = (): void => {
  const loader: PluginServerLoader = {
    loadServerModule({ source }) {
      const versionTag = source.includes('v2') ? 'v2' : 'v1';
      return Promise.resolve({
        setup(ctx) {
          (ctx as UpstreamServerPluginContext).registerUpstream(makePluginRegistration('acme', versionTag));
        },
      });
    },
  };
  initPluginServerLoader(loader);
};

afterEach(() => {
  resetPluginServerLoaderForTesting();
});

describe('/api/plugins control-plane routes & degraded upstream lifecycle', () => {
  test('buildPluginWebAssetUrl and parsePluginWebAssetPath encode segments safely and reject encoded slashes', () => {
    const sha = 'a'.repeat(64);
    const url = buildPluginWebAssetUrl('acme-plugin', sha, 'web/my file.mjs');
    expect(url).toBe(`/api/plugins/acme-plugin/${sha}/assets/web/my%20file.mjs`);
    expect(parsePluginWebAssetPath(url, 'acme-plugin', sha)).toBe('web/my file.mjs');
    expect(parsePluginWebAssetPath(`/api/plugins/acme-plugin/${sha}/assets/web%2Findex.mjs`, 'acme-plugin', sha)).toBeNull();
    expect(parsePluginWebAssetPath(`/api/plugins/acme-plugin/${sha}/assets/web//index.mjs`, 'acme-plugin', sha)).toBeNull();
  });

  test('enforces direct admin auth (session / x-floway-admin-key allowed; admin API key & non-admin rejected 403)', async () => {
    const { repo, adminSession, adminKey } = await setupAppTest({ upstream: null });
    installTestLoader();

    const nonAdminSession = (await repo.sessions.create(2)).id;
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

    expect((await requestApp('/api/plugins', {})).status).toBe(401);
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

    expect((await requestApp('/api/plugins/web-runtime', {
      headers: { 'x-api-key': adminApiKey },
    })).status).toBe(200);
    const apiKeyAdminList = await requestApp('/api/plugins', {
      headers: { 'x-api-key': adminApiKey },
    });
    expect(apiKeyAdminList.status).toBe(403);
    expect(((await apiKeyAdminList.json()) as { error: string }).error).toContain('Direct admin authentication');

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

  test('supports unified idempotent install/update, web asset serving, dynamic upstream CRUD/actions, degraded state, models-only 409 precedence, lossless export, and uninstall', async () => {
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
    expect(validated.id).toBe('acme-plugin');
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
    expect(installed.id).toBe('acme-plugin');
    expect(installed.status).toBe('active');

    const downloadRes = await requestApp('/api/plugins/acme-plugin/archive', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(downloadRes.headers.get('content-disposition')).toBe('attachment; filename="acme-plugin-1.0.0.flwplg"');
    expect(new Uint8Array(await downloadRes.arrayBuffer())).toEqual(archiveV1);

    const missingArchiveRes = await requestApp('/api/plugins/nonexistent/archive', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(missingArchiveRes.status).toBe(404);

    // Re-uploading via POST /api/plugins is idempotent and returns 200.
    const idempotentRes = await requestApp('/api/plugins', {
      method: 'POST',
      headers: {
        'x-floway-session': adminSession,
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(archiveV1),
    });
    expect(idempotentRes.status).toBe(200);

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

    const encodedSlashRes = await requestApp(`/api/plugins/acme-plugin/${installed.sha256}/assets/web%2Findex.mjs`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(encodedSlashRes.status).toBe(404);

    const serverLeakRes = await requestApp(`/api/plugins/acme-plugin/${installed.sha256}/assets/server/index.mjs`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(serverLeakRes.status).toBe(404);
    const manifestLeakRes = await requestApp(`/api/plugins/acme-plugin/${installed.sha256}/assets/manifest.json`, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(manifestLeakRes.status).toBe(404);

    const createUpstreamRes = await requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({
        kind: 'acme',
        name: 'Acme Prod',
        hue: 180,
        config: { baseUrl: 'https://acme.example.com', secret: 'top-secret' },
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
      }),
    });
    expect(createUpstreamRes.status).toBe(201);
    const createdUpstream = (await createUpstreamRes.json()) as { id: string; kind: string; config: { secretSet: boolean } };
    expect(createdUpstream.kind).toBe('acme');
    expect(createdUpstream.config.secretSet).toBe(true);

    // Seed runtime state on the upstream so export round-trip verifies state preservation.
    const storedBeforeDisable = (await repo.upstreams.getById(createdUpstream.id))!;
    await repo.upstreams.replace({
      previous: storedBeforeDisable,
      upstream: { ...storedBeforeDisable, state: { token: 'persisted-oauth-token' } },
      replaceState: true,
    });

    const echoRes = await requestApp('/api/upstreams/acme/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ msg: 'hello' }),
    });
    expect(echoRes.status).toBe(200);
    expect(await echoRes.json()).toEqual({ ok: true, version: 'v1', username: 'admin', msg: 'hello' });

    // Legitimate 404 returned by a matched plugin action handler must be preserved.
    const plugin404Res = await requestApp('/api/upstreams/acme/explicit-not-found', {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    expect(plugin404Res.status).toBe(404);
    expect(await plugin404Res.json()).toEqual({ error: 'plugin domain not found' });

    const crashRes = await requestApp('/api/upstreams/acme/crash', {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    expect(crashRes.status).toBe(500);
    const crashBody = (await crashRes.json()) as { error: { type: string; message: string } };
    expect(crashBody.error.type).toBe('internal_error');
    expect(crashBody.error.message).toBe('plugin action boom');

    // Unmatched `/api/upstreams/:kind/*` falls through to downstream routes and
    // must preserve downstream HTTPExceptions instead of turning them into 500.
    const conflictSpy = vi.spyOn(repo.upstreams, 'getById').mockRejectedValueOnce(
      new HTTPException(409, { message: 'Upstream acme changed concurrently' }),
    );
    try {
      const fallthroughRes = await requestApp('/api/upstreams/acme/list-models', {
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

    const echoV2Res = await requestApp('/api/upstreams/acme/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ msg: 'after-upgrade' }),
    });
    expect(echoV2Res.status).toBe(200);
    expect(await echoV2Res.json()).toEqual({ ok: true, version: 'v2', username: 'admin', msg: 'after-upgrade' });

    const disableRes = await requestApp('/api/plugins/acme-plugin', {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(((await disableRes.json()) as PluginRuntimeReport).status).toBe('disabled');

    // Disabled plugin web assets must not be served.
    const disabledAssetRes = await requestApp(entryUrl, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(disabledAssetRes.status).toBe(404);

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

    // Backup export preserves raw config & state without injecting pluginUnavailable.
    const exportRes = await requestApp('/api/export', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as {
      data: {
        upstreams: Array<{
          pluginUnavailable?: boolean;
          config: { secret?: string };
          state: { token?: string } | null;
        }>;
      };
    };
    expect(exported.data.upstreams[0]!.pluginUnavailable).toBeUndefined();
    expect(exported.data.upstreams[0]!.config.secret).toBe('top-secret');
    expect(exported.data.upstreams[0]!.state).toEqual({ token: 'persisted-oauth-token' });

    // Models-only user editing manual_models while plugin is unavailable receives 409 (not 403).
    const modelsOnlySession = (await repo.sessions.create(2)).id;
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

    const blockedUninstall = await requestApp('/api/plugins/acme-plugin', {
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
      contributionId: 'acme',
      resourceId: createdUpstream.id,
    });

    const deleteUpstreamRes = await requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'DELETE',
      headers: { 'x-floway-session': adminSession },
    });
    expect(deleteUpstreamRes.status).toBe(200);

    const finalUninstall = await requestApp('/api/plugins/acme-plugin', {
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
});
