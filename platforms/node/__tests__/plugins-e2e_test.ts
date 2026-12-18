import '@floway-dev/gateway-runtime/testing/setup';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { createNodePluginServerLoader } from '../src/plugin-server-loader.ts';
import { createApp } from '@floway-dev/gateway';
import { getPluginManager, initPluginServerLoader } from '@floway-dev/gateway-plugins';
import type { PluginRuntimeReport, PluginWebRuntimeResponse } from '@floway-dev/gateway-plugins-shared';
import {
  createAppTestHarness,
  MOCKED_FETCH_EGRESS,
} from '@floway-dev/gateway-runtime/testing';
import {
  BUILTIN_UPSTREAM_VENDORS,
  buildPluginArchive,
  checkPluginArchive,
  initPluginProject,
} from '@floway-dev/plugin-sdk';
import { withMockedFetch } from '@floway-dev/test-utils';
import { upstreamRegistry } from '@floway-dev/upstream';

const app = createApp();

const harness = createAppTestHarness({
  app,
  installDefaultMocks: false,
  onReset: () => {
    getPluginManager().resetForTesting();
  },
});

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const sseResponse = (events: ReadonlyArray<{ readonly data: string | Record<string, unknown> }>): Response => {
  const payload = events
    .map(event => `data: ${typeof event.data === 'string' ? event.data : JSON.stringify(event.data)}\n\n`)
    .join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
};

const uploadPluginOctetStream = (
  adminKey: string,
  bytes: Uint8Array,
  method: 'POST' | 'PUT' = 'POST',
  path = '/api/plugins',
) =>
  harness.requestApp(path, {
    method,
    headers: {
      'x-floway-admin-key': adminKey,
      'content-type': 'application/octet-stream',
    },
    body: toArrayBuffer(bytes),
  });

const uploadPluginMultipart = (adminKey: string, fileName: string, bytes: Uint8Array) => {
  const form = new FormData();
  form.append('file', new Blob([toArrayBuffer(bytes)], { type: 'application/octet-stream' }), fileName);
  return harness.requestApp('/api/plugins', {
    method: 'POST',
    headers: { 'x-floway-admin-key': adminKey },
    body: form,
  });
};

afterEach(async () => {
  getPluginManager().resetForTesting();
  initPluginServerLoader(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Node plugin system end-to-end', () => {
  test('builds all 8 built-in upstreams into .flwplg, passes checkPluginArchive, loads on Node B2-factory, serves web assets, and rolls back on uninstall', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-builtins-');
    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, adminSession } = await harness.setupAppTest({ upstream: null });

    for (const vendor of BUILTIN_UPSTREAM_VENDORS) {
      const built = await buildPluginArchive({ builtin: vendor, writeArchive: false });
      const checked = checkPluginArchive(built.archiveBytes);
      expect(checked.errors, vendor).toEqual([]);
      expect(checked.diagnostics, vendor).toEqual([]);
      expect(checked.ok, vendor).toBe(true);

      const uploadRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
      expect(uploadRes.status, vendor).toBe(201);
      const report = await uploadRes.json() as PluginRuntimeReport;

      expect(report.id, vendor).toBe(`floway.builtin.${vendor}`);
      expect(report.diagnostics, vendor).toEqual([]);
      expect(report.status, vendor).toBe('active');
      expect(report.serverStatus, vendor).toBe('active');
      expect(report.webStatus, vendor).toBe('compatible');
      expect(report.overridesBuiltins, vendor).toEqual([vendor]);
      expect(report.inUse, vendor).toEqual([]);
      expect(upstreamRegistry.getPluginOwner(vendor), vendor).toBe(report.id);

      const runtimeRes = await harness.requestApp('/api/plugins/web-runtime', {
        headers: { 'x-floway-session': adminSession },
      });
      expect(runtimeRes.status, vendor).toBe(200);
      const runtime = await runtimeRes.json() as PluginWebRuntimeResponse;
      const webEntry = runtime.plugins.find(entry => entry.id === report.id);
      expect(webEntry?.status, vendor).toBe('compatible');
      expect(webEntry?.entryUrl, vendor).toBeTruthy();
      expect(webEntry?.styleUrls.length, vendor).toBeGreaterThan(0);
      expect(webEntry?.localeUrls.en, vendor).toBeTruthy();
      expect(webEntry?.localeUrls['zh-Hans'], vendor).toBeTruthy();

      const bundleRes = await harness.requestApp(webEntry!.entryUrl!, {
        headers: { 'x-floway-session': adminSession },
      });
      expect(bundleRes.status, vendor).toBe(200);
      const bundleText = await bundleRes.text();
      expect(bundleText, vendor).toContain('__flowayImport');

      const deleteRes = await harness.requestApp(`/api/plugins/${encodeURIComponent(report.id)}`, {
        method: 'DELETE',
        headers: { 'x-floway-admin-key': adminKey },
      });
      expect(deleteRes.status, vendor).toBe(200);
      expect(upstreamRegistry.getPluginOwner(vendor), vendor).toBeNull();
      expect(upstreamRegistry.has(vendor), vendor).toBe(true);
    }
  });

  test('executes real custom.flwplg data-plane SSE streaming, copilot.flwplg control-plane routes, and falls back to built-in after uninstall', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-deep-');
    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, apiKey } = await harness.setupAppTest({ upstream: null });

    const customBuilt = await buildPluginArchive({ builtin: 'custom', writeArchive: false });
    const copilotBuilt = await buildPluginArchive({ builtin: 'copilot', writeArchive: false });

    const customInstallRes = await uploadPluginMultipart(adminKey, 'custom.flwplg', customBuilt.archiveBytes);
    expect(customInstallRes.status).toBe(201);
    const customReport = await customInstallRes.json() as PluginRuntimeReport;
    expect(customReport.diagnostics).toEqual([]);
    expect(customReport.status).toBe('active');
    expect(upstreamRegistry.getPluginOwner('custom')).toBe('floway.builtin.custom');

    const copilotInstallRes = await uploadPluginOctetStream(adminKey, copilotBuilt.archiveBytes);
    expect(copilotInstallRes.status).toBe(201);
    const copilotReport = await copilotInstallRes.json() as PluginRuntimeReport;
    expect(copilotReport.diagnostics).toEqual([]);
    expect(copilotReport.status).toBe('active');
    expect(upstreamRegistry.getPluginOwner('copilot')).toBe('floway.builtin.copilot');

    // Create a custom upstream backed by the plugin-overridden `custom` kind.
    const createUpstreamRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'custom',
        name: 'Plugin Custom Upstream',
        hue: 210,
        enabled: true,
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
        config: {
          baseUrl: 'https://plugin-custom.example.com',
          apiKey: 'sk-plugin-custom',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
        },
        manual_models: [
          {
            upstreamModelId: 'gpt-plugin-test',
            endpoints: { openaiChatCompletions: {} },
          },
        ],
      }),
    });
    expect(createUpstreamRes.status).toBe(201);

    // Built-in override stays uninstallable (`inUse: false`) even with active rows.
    const listRes = await harness.requestApp('/api/plugins', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    const listBody = await listRes.json() as { plugins: PluginRuntimeReport[] };
    expect(listBody.plugins.find(p => p.id === 'floway.builtin.custom')?.inUse).toEqual([]);

    // Exercise real data-plane streaming through the plugin-overridden custom pipeline.
    let upstreamRequests = 0;
    await withMockedFetch(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://plugin-custom.example.com/v1/chat/completions') {
        upstreamRequests += 1;
        return sseResponse([
          {
            data: {
              id: 'chatcmpl-plugin-1',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-plugin-test',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from plugin' }, finish_reason: null }],
            },
          },
          {
            data: {
              id: 'chatcmpl-plugin-1',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-plugin-test',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
          },
          { data: '[DONE]' },
        ]);
      }
      if (url === 'https://github.com/login/device/code') {
        return Response.json({
          device_code: 'dev-code-123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        });
      }
      throw new Error(`Unexpected outbound fetch: ${url}`);
    }, async () => {
      const chatRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-plugin-test',
          stream: true,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      const sseBody = await chatRes.text();
      expect(chatRes.status, sseBody).toBe(200);
      expect(chatRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseBody).toContain('hello from plugin');
      expect(upstreamRequests).toBe(1);

      // Exercise plugin-overridden copilot control-plane route via dynamic `/api/upstreams/:kind/*` dispatch.
      const deviceStartRes = await harness.requestApp('/api/upstreams/copilot/oauth/device-login/start', {
        method: 'POST',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          record: {
            id: '',
            kind: 'copilot',
            name: 'Copilot Draft',
            enabled: true,
            proxy_fallback_list: MOCKED_FETCH_EGRESS,
            config: { githubHost: 'github.com' },
            state: null,
          },
        }),
      });
      expect(deviceStartRes.status).toBe(200);
      const devicePayload = await deviceStartRes.json() as { user_code: string };
      expect(devicePayload.user_code).toBe('ABCD-1234');

      // Uninstall custom.flwplg and confirm seamless fallback to built-in custom.
      const uninstallRes = await harness.requestApp('/api/plugins/floway.builtin.custom', {
        method: 'DELETE',
        headers: { 'x-floway-admin-key': adminKey },
      });
      expect(uninstallRes.status).toBe(200);
      expect(upstreamRegistry.getPluginOwner('custom')).toBeNull();

      const fallbackChatRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-plugin-test',
          stream: true,
          messages: [{ role: 'user', content: 'after uninstall' }],
        }),
      });
      expect(fallbackChatRes.status).toBe(200);
      expect(await fallbackChatRes.text()).toContain('hello from plugin');
      expect(upstreamRequests).toBe(2);
    });
  });

  test('scaffolds, builds, installs, routes, guards in-use uninstall with 409, upgrades, degrades on disable, and uninstalls a third-party plugin', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-third-party-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-third-party-src-');
    const pluginDir = join(workspaceRoot, 'acme-e2e');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, apiKey } = await harness.setupAppTest({ upstream: null });

    initPluginProject(pluginDir, {
      id: 'acme.e2e-upstream',
      kind: 'acme-e2e',
      displayName: 'Acme E2E',
    });

    const builtV1 = await buildPluginArchive({
      configPath: join(pluginDir, 'floway.plugin.ts'),
      writeArchive: false,
    });
    expect(checkPluginArchive(builtV1.archiveBytes).ok).toBe(true);

    const installRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.diagnostics).toEqual([]);
    expect(installReport.status).toBe('active');
    expect(installReport.overridesBuiltins).toEqual([]);
    expect(installReport.inUse).toEqual([]);

    // Create an upstream of the third-party kind and exercise streaming traffic.
    const createRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'acme-e2e',
        name: 'Acme E2E Account',
        hue: 160,
        enabled: true,
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
        config: {
          baseUrl: 'https://acme-e2e.example.com/v1',
          apiKey: 'sk-acme-e2e',
        },
        manual_models: [
          {
            upstreamModelId: 'acme-chat-1',
            endpoints: { openaiChatCompletions: {} },
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdUpstream = await createRes.json() as { id: string };

    await withMockedFetch(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://acme-e2e.example.com/v1/chat/completions');
      return sseResponse([
        {
          data: {
            id: 'chatcmpl-acme-1',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'acme-chat-1',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from third-party' }, finish_reason: 'stop' }],
          },
        },
        { data: '[DONE]' },
      ]);
    }, async () => {
      const streamRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'acme-chat-1',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      const streamBody = await streamRes.text();
      expect(streamRes.status, streamBody).toBe(200);
      expect(streamBody).toContain('hello from third-party');
    });

    // Plugin is now occupied -> uninstall blocked with 409.
    const blockedDeleteRes = await harness.requestApp('/api/plugins/acme.e2e-upstream', {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(blockedDeleteRes.status).toBe(409);
    const blockedBody = await blockedDeleteRes.json() as { inUse?: Array<{ kind: string; upstreamId: string }> };
    expect(blockedBody.inUse).toEqual([
      expect.objectContaining({ kind: 'upstream', upstreamId: createdUpstream.id, upstreamKind: 'acme-e2e' }),
    ]);

    // In-place upgrade to 0.2.0 retaining `acme-e2e` succeeds.
    const configPath = join(pluginDir, 'floway.plugin.ts');
    const configSrc = await readFile(configPath, 'utf8');
    await writeFile(configPath, configSrc.replace("version: '0.1.0'", "version: '0.2.0'"), 'utf8');
    const builtV2 = await buildPluginArchive({ configPath, writeArchive: false });

    const upgradeRes = await uploadPluginOctetStream(
      adminKey,
      builtV2.archiveBytes,
      'PUT',
      '/api/plugins/acme.e2e-upstream',
    );
    expect(upgradeRes.status).toBe(200);
    const upgradeReport = await upgradeRes.json() as PluginRuntimeReport;
    expect(upgradeReport.version).toBe('0.2.0');
    expect(upgradeReport.inUse).toEqual([
      expect.objectContaining({ kind: 'upstream', upstreamId: createdUpstream.id, upstreamKind: 'acme-e2e' }),
    ]);

    // Disabling the plugin leaves existing upstreams readable as degraded without crashing GET /api/upstreams.
    const disableRes = await harness.requestApp('/api/plugins/acme.e2e-upstream', {
      method: 'PATCH',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);

    const upstreamsRes = await harness.requestApp('/api/upstreams', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(upstreamsRes.status).toBe(200);
    const upstreamsBody = await upstreamsRes.json() as Array<{ id: string; kind: string; pluginUnavailable?: boolean }>;
    expect(upstreamsBody).toContainEqual(
      expect.objectContaining({ id: createdUpstream.id, kind: 'acme-e2e', pluginUnavailable: true }),
    );

    // Deleting the occupying upstream unblocks uninstall.
    const deleteUpstreamRes = await harness.requestApp(`/api/upstreams/${createdUpstream.id}`, {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(deleteUpstreamRes.status).toBe(200);

    const finalDeleteRes = await harness.requestApp('/api/plugins/acme.e2e-upstream', {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(finalDeleteRes.status).toBe(200);
    expect(upstreamRegistry.has('acme-e2e')).toBe(false);
  });
});
