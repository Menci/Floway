import '@floway-dev/gateway-runtime/testing/setup';

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { createNodePluginServerLoader } from '../src/plugin-server-loader.ts';
import { createApp } from '@floway-dev/gateway';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
} from '@floway-dev/gateway-plugins';
import type {
  PluginRuntimeReport,
  PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { getRepo } from '@floway-dev/gateway-repo';
import {
  createAppTestHarness,
  MOCKED_FETCH_EGRESS,
} from '@floway-dev/gateway-runtime/testing';
import { runScheduledMaintenance } from '@floway-dev/gateway-scheduled';
import { getFileStore } from '@floway-dev/platform';
import {
  buildPluginArchive,
  checkPluginArchive,
  initPluginProject,
} from '@floway-dev/plugin-sdk';
import {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
} from '@floway-dev/plugin-sdk/repo';
import {
  ACME_REQUEST_GUARD_HEADERS,
  ACME_REQUEST_GUARD_PLUGIN_ID,
  writeAcmeRequestGuardPlugin,
} from '@floway-dev/plugin-sdk/testing';
import { withMockedFetch } from '@floway-dev/test-utils';
import { upstreamRegistry } from '@floway-dev/upstream';

const { app, pluginManager, createPluginScheduledJobExecutor } = createApp();

const harness = createAppTestHarness({
  app,
  installDefaultMocks: false,
  onReset: () => {
    pluginManager.resetForTesting();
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
  path = '/api/plugins',
) =>
  harness.requestApp(path, {
    method: 'POST',
    headers: {
      'x-floway-admin-key': adminKey,
      'content-type': 'application/octet-stream',
    },
    body: toArrayBuffer(bytes),
  });

afterEach(async () => {
  vi.useRealTimers();
  pluginManager.resetForTesting();
  resetPluginServerLoaderForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Node plugin system end-to-end', () => {
  test('builds all 8 built-in upstreams into .flwplg, loads on Node factory module, and rolls back on uninstall', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-builtins-');
    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey } = await harness.setupAppTest({ upstream: null });

    for (const vendor of discoverBuiltinUpstreamVendors()) {
      const built = await buildBuiltinPluginArchive(vendor, { writeArchive: false });

      const uploadRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
      expect(uploadRes.status, vendor).toBe(201);
      const report = await uploadRes.json() as PluginRuntimeReport;

      expect(report.id, vendor).toBe(`floway.builtin.${vendor}`);
      expect(report.diagnostics, vendor).toEqual([]);
      expect(report.status, vendor).toBe('active');
      expect(report.serverStatus, vendor).toBe('active');
      expect(report.webStatus, vendor).toBe('compatible');
      expect(report.inUse, vendor).toEqual([]);
      expect(upstreamRegistry.getPluginOwner(vendor), vendor).toBe(report.id);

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

    const customBuilt = await buildBuiltinPluginArchive('custom', { writeArchive: false });
    const copilotBuilt = await buildBuiltinPluginArchive('copilot', { writeArchive: false });

    const customInstallRes = await uploadPluginOctetStream(adminKey, customBuilt.archiveBytes);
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

    const listRes = await harness.requestApp('/api/plugins', {
      headers: { 'x-floway-admin-key': adminKey },
    });
    const listBody = await listRes.json() as { plugins: PluginRuntimeReport[] };
    expect(listBody.plugins.find(p => p.id === 'floway.builtin.custom')?.inUse).toEqual([]);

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

  test('scaffolds, builds, installs, routes, and upgrades a third-party plugin', { timeout: 30_000 }, async () => {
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

    const installRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.diagnostics).toEqual([]);
    expect(installReport.status).toBe('active');
    expect(installReport.inUse).toEqual([]);

    const createRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'acme.e2e-upstream:acme-e2e',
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

    const configPath = join(pluginDir, 'floway.plugin.ts');
    const configSrc = await readFile(configPath, 'utf8');
    await writeFile(configPath, configSrc.replace("version: '0.1.0'", "version: '0.2.0'"), 'utf8');
    const builtV2 = await buildPluginArchive({ configPath, writeArchive: false });

    const upgradeRes = await uploadPluginOctetStream(adminKey, builtV2.archiveBytes);
    expect(upgradeRes.status).toBe(200);
    const upgradeReport = await upgradeRes.json() as PluginRuntimeReport;
    expect(upgradeReport.version).toBe('0.2.0');
    expect(upgradeReport.inUse).toEqual([
      expect.objectContaining({
        contributionType: 'upstream',
        contributionId: 'acme.e2e-upstream:acme-e2e',
        resourceId: createdUpstream.id,
      }),
    ]);
  });

  test('builds, validates, installs, and executes real acme.request-guard pipeline-stage archive across OpenAI SSE, Gemini SSE, custom ingressHeadersRules, failover, and disable/uninstall', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-request-guard-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-request-guard-src-');
    const pluginDir = join(workspaceRoot, 'acme-request-guard');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, apiKey } = await harness.setupAppTest({ upstream: null });

    const configPath = await writeAcmeRequestGuardPlugin(pluginDir);
    const built = await buildPluginArchive({ configPath, writeArchive: false });
    expect(built.manifest.id).toBe(ACME_REQUEST_GUARD_PLUGIN_ID);
    expect(built.manifest.contributions.pipelineStages).toHaveLength(4);

    const checked = await checkPluginArchive(built.archiveBytes);
    expect(checked.ok, JSON.stringify(checked.diagnostics)).toBe(true);
    expect(checked.diagnostics).toEqual([]);

    const validateRes = await uploadPluginOctetStream(adminKey, built.archiveBytes, '/api/plugins/validate');
    expect(validateRes.status).toBe(200);
    const validateReport = await validateRes.json() as PluginRuntimeReport;
    expect(validateReport.serverStatus).toBe('active');
    expect(validateReport.diagnostics).toEqual([]);

    const installRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.status).toBe('active');
    expect(installReport.serverStatus).toBe('active');
    expect(installReport.diagnostics).toEqual([]);

    const createCustomUpstream = async (name: string, baseUrl: string): Promise<string> => {
      const res = await harness.requestApp('/api/upstreams', {
        method: 'POST',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'custom',
          name,
          hue: 200,
          enabled: true,
          proxy_fallback_list: MOCKED_FETCH_EGRESS,
          config: {
            baseUrl,
            apiKey: `sk-${name.toLowerCase().replaceAll(' ', '-')}`,
            endpoints: {
              openaiChatCompletions: {},
              geminiGenerateContent: {},
            },
            ingressHeadersRules: [
              { key: ACME_REQUEST_GUARD_HEADERS.traceId, value: null },
              { key: ACME_REQUEST_GUARD_HEADERS.selectedUpstream, value: null },
            ],
            modelsFetch: { enabled: false, authStyle: 'bearer' },
          },
          manual_models: [
            {
              upstreamModelId: 'gpt-guard-test',
              endpoints: { openaiChatCompletions: {} },
            },
            {
              upstreamModelId: 'gemini-guard-test',
              endpoints: { geminiGenerateContent: {} },
            },
          ],
        }),
      });
      expect(res.status, await res.clone().text()).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    const primaryId = await createCustomUpstream('Guard Primary', 'https://guard-primary.example.com');
    const secondaryId = await createCustomUpstream('Guard Secondary', 'https://guard-secondary.example.com');

    interface RecordedOutboundCall {
      readonly url: string;
      readonly traceId: string | null;
      readonly selectedUpstream: string | null;
      readonly unlisted: string | null;
    }

    const outboundCalls: RecordedOutboundCall[] = [];
    let failPrimary = false;

    const recordCall = (request: Request): string => {
      const { url, headers } = request;
      outboundCalls.push({
        url,
        traceId: headers.get(ACME_REQUEST_GUARD_HEADERS.traceId),
        selectedUpstream: headers.get(ACME_REQUEST_GUARD_HEADERS.selectedUpstream),
        unlisted: headers.get('x-unlisted-header'),
      });
      return url;
    };

    await withMockedFetch(async request => {
      const url = recordCall(request);
      if (url === 'https://guard-primary.example.com/v1/chat/completions') {
        if (failPrimary) {
          return Response.json(
            { error: { message: 'Primary temporarily unavailable', type: 'server_error' } },
            { status: 503 },
          );
        }
        return sseResponse([
          {
            data: {
              id: 'chatcmpl-primary',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-guard-test',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from primary' }, finish_reason: 'stop' }],
            },
          },
          { data: '[DONE]' },
        ]);
      }
      if (url === 'https://guard-secondary.example.com/v1/chat/completions') {
        return sseResponse([
          {
            data: {
              id: 'chatcmpl-secondary',
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'gpt-guard-test',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from secondary' }, finish_reason: 'stop' }],
            },
          },
          { data: '[DONE]' },
        ]);
      }
      if (url.startsWith('https://guard-primary.example.com/v1beta/models/gemini-guard-test:streamGenerateContent')) {
        return sseResponse([
          {
            data: {
              candidates: [{
                content: { role: 'model', parts: [{ text: 'hello gemini sse' }] },
                finishReason: 'STOP',
              }],
            },
          },
        ]);
      }
      throw new Error(`Unexpected outbound fetch: ${url}`);
    }, async () => {
      const sseChatRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.traceId]: 'trace-openai-sse',
          'x-unlisted-header': 'should-be-stripped',
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          stream: true,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      const sseChatBody = await sseChatRes.text();
      expect(sseChatRes.status, sseChatBody).toBe(200);
      expect(sseChatRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseChatRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBe(`${primaryId};trace=trace-openai-sse`);
      expect(sseChatBody).toContain('hello from primary');
      expect(outboundCalls.at(-1)).toEqual({
        url: 'https://guard-primary.example.com/v1/chat/completions',
        traceId: 'trace-openai-sse',
        selectedUpstream: primaryId,
        unlisted: null,
      });

      const callsBeforePrefer = outboundCalls.length;
      const preferRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.traceId]: 'trace-prefer',
          [ACME_REQUEST_GUARD_HEADERS.preferUpstream]: secondaryId,
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          stream: true,
          messages: [{ role: 'user', content: 'prefer secondary' }],
        }),
      });
      const preferBody = await preferRes.text();
      expect(preferRes.status, preferBody).toBe(200);
      expect(preferRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBe(`${secondaryId};trace=trace-prefer`);
      expect(preferBody).toContain('hello from secondary');
      expect(outboundCalls.slice(callsBeforePrefer)).toEqual([{
        url: 'https://guard-secondary.example.com/v1/chat/completions',
        traceId: 'trace-prefer',
        selectedUpstream: secondaryId,
        unlisted: null,
      }]);

      failPrimary = true;
      const callsBeforeFailover = outboundCalls.length;
      const failoverRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.traceId]: 'trace-failover',
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          stream: true,
          messages: [{ role: 'user', content: 'trigger failover' }],
        }),
      });
      failPrimary = false;
      const failoverBody = await failoverRes.text();
      expect(failoverRes.status, failoverBody).toBe(200);
      expect(failoverRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBe(`${secondaryId};trace=trace-failover`);
      expect(failoverBody).toContain('hello from secondary');
      expect(outboundCalls.slice(callsBeforeFailover).map(c => c.selectedUpstream)).toEqual([primaryId, secondaryId]);

      const geminiSseRes = await harness.requestApp('/v1beta/models/gemini-guard-test:streamGenerateContent?alt=sse', {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey.key,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.traceId]: 'trace-gemini-sse',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'hello gemini' }] }],
        }),
      });
      const geminiSseBody = await geminiSseRes.text();
      expect(geminiSseRes.status, geminiSseBody).toBe(200);
      expect(geminiSseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(geminiSseRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBe(`${primaryId};trace=trace-gemini-sse`);
      expect(geminiSseBody).toContain('hello gemini sse');

      const disableRes = await harness.requestApp(`/api/plugins/${encodeURIComponent(ACME_REQUEST_GUARD_PLUGIN_ID)}`, {
        method: 'PATCH',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);

      const afterDisableRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.block]: 'true',
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          stream: true,
          messages: [{ role: 'user', content: 'after disable' }],
        }),
      });
      expect(afterDisableRes.status).toBe(200);
      expect(afterDisableRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBeNull();
      expect(await afterDisableRes.text()).toContain('hello from primary');

      const reenableRes = await harness.requestApp(`/api/plugins/${encodeURIComponent(ACME_REQUEST_GUARD_PLUGIN_ID)}`, {
        method: 'PATCH',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      expect(reenableRes.status).toBe(200);

      const blockedAgainRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.block]: 'true',
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          messages: [{ role: 'user', content: 'blocked again' }],
        }),
      });
      expect(blockedAgainRes.status).toBe(403);

      const uninstallRes = await harness.requestApp(`/api/plugins/${encodeURIComponent(ACME_REQUEST_GUARD_PLUGIN_ID)}`, {
        method: 'DELETE',
        headers: { 'x-floway-admin-key': adminKey },
      });
      expect(uninstallRes.status).toBe(200);

      const afterUninstallRes = await harness.requestApp('/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.key}`,
          'content-type': 'application/json',
          [ACME_REQUEST_GUARD_HEADERS.block]: 'true',
        },
        body: JSON.stringify({
          model: 'gpt-guard-test',
          stream: true,
          messages: [{ role: 'user', content: 'after uninstall' }],
        }),
      });
      expect(afterUninstallRes.status).toBe(200);
      expect(afterUninstallRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBeNull();
      expect(await afterUninstallRes.text()).toContain('hello from primary');
    });
  });

  test('builds, uploads, executes, disables, re-enables, and uninstalls real server-only acme.catalog-curator .flwplg', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-curator-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-curator-src-');
    const pluginDir = join(workspaceRoot, 'acme-catalog-curator');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { repo, adminKey, apiKey } = await harness.setupAppTest({ upstream: null });
    const user = (await repo.users.getById(apiKey.userId))!;
    await repo.modelAliases.deleteAll();

    await mkdir(join(pluginDir, 'src/server'), { recursive: true });
    await writeFile(
      join(pluginDir, 'floway.plugin.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        '',
        'export default defineFlowayPlugin({',
        "  id: 'acme.catalog-curator',",
        "  name: 'Acme Catalog Curator',",
        "  version: '0.1.0',",
        "  description: 'Multi-tenant model catalog curation and Acme discovery feed',",
        "  author: 'Acme',",
        '  contributions: {',
        '    modelsCatalog: {',
        "      transforms: [{ id: 'acme.catalog-curator:tenant-transform', order: 10 }],",
        "      formatters: [{ id: 'acme.catalog-curator:acme-feed', order: 10 }],",
        '    },',
        '  },',
        "  server: { entry: './src/server/index.ts' },",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(pluginDir, 'src/server/index.ts'),
      [
        'import type {',
        '  ModelsCatalogApiKey,',
        '  ModelsCatalogEntry,',
        '  ModelsCatalogFormatter,',
        '  ModelsCatalogPluginContext,',
        '  ModelsCatalogRequestContext,',
        '  ModelsCatalogTransform,',
        '  ModelsCatalogUser,',
        '  PublicModel,',
        "} from '@floway-dev/plugin-sdk';",
        '',
        "const TENANT_TRANSFORM_ID = 'acme.catalog-curator:tenant-transform';",
        "const ACME_FEED_FORMATTER_ID = 'acme.catalog-curator:acme-feed';",
        '',
        "const TIER_HEADER = 'x-acme-tier';",
        "const LABEL_PREFIX_HEADER = 'x-acme-label-prefix';",
        "const CATALOG_FORMAT_HEADER = 'x-acme-catalog-format';",
        '',
        'const isLiteTier = (ctx: ModelsCatalogRequestContext): boolean =>',
        "  ctx.headers.get(TIER_HEADER)?.trim().toLowerCase() === 'lite';",
        '',
        'const isRestrictedInLiteTier = (model: Readonly<PublicModel>): boolean => {',
        '  const normalizedId = model.id.toLowerCase();',
        "  return normalizedId.includes('pro') || normalizedId.includes('ultra');",
        '};',
        '',
        'const applyLabelPrefix = (entry: ModelsCatalogEntry, prefix: string): ModelsCatalogEntry => ({',
        '  ...entry,',
        '  model: {',
        '    ...entry.model,',
        '    display_name: `${prefix}${entry.model.display_name}`,',
        '  },',
        '});',
        '',
        'const describeCaller = (user: ModelsCatalogUser, apiKey: ModelsCatalogApiKey) => ({',
        '  tenant: user.username,',
        '  apiKeyId: apiKey.id,',
        '});',
        '',
        'const tenantTransform: ModelsCatalogTransform = async (entries, ctx) => {',
        "  const hits = await ctx.kv.increment('curate-hits');",
        "  await ctx.files.put('last-hit.txt', `${ctx.pluginId}:${hits}`);",
        '  const lite = isLiteTier(ctx);',
        '  const labelPrefix = ctx.headers.get(LABEL_PREFIX_HEADER);',
        '  const hasPrefix = labelPrefix !== null && labelPrefix.length > 0;',
        '  if (!lite && !hasPrefix) return entries;',
        '  const filtered = lite ? entries.filter(entry => !isRestrictedInLiteTier(entry.model)) : entries;',
        '  return hasPrefix ? filtered.map(entry => applyLabelPrefix(entry, labelPrefix)) : filtered;',
        '};',
        '',
        'const isAcmeFeedV1Request = (ctx: ModelsCatalogRequestContext): boolean =>',
        "  ctx.headers.get(CATALOG_FORMAT_HEADER)?.trim().toLowerCase() === 'v1';",
        '',
        'const acmeFeedFormatter: ModelsCatalogFormatter = {',
        '  match: isAcmeFeedV1Request,',
        '  format: async (entries: readonly ModelsCatalogEntry[], ctx: ModelsCatalogRequestContext): Promise<Response> => {',
        "    const hitRecord = await ctx.kv.get<number>('curate-hits');",
        "    const markerFile = await ctx.files.get('last-hit.txt');",
        "    const generationEntries = entries.filter(entry => entry.model.kind === 'generation');",
        '    const payload = {',
        "      schema: 'acme.catalog.v1',",
        '      pluginId: ctx.pluginId,',
        '      hits: hitRecord?.value ?? 0,',
        '      marker: markerFile ? new TextDecoder().decode(markerFile.data) : null,',
        '      ...describeCaller(ctx.user, ctx.apiKey),',
        '      total: generationEntries.length,',
        '      models: generationEntries.map(({ model, contributions }) => ({',
        '        id: model.id,',
        '        label: model.display_name,',
        '        contextWindow: model.limits.max_context_window_tokens ?? null,',
        '        upstreams: contributions.map(c => c.upstream.name),',
        '      })),',
        '    };',
        '    return new Response(JSON.stringify(payload), {',
        '      status: 200,',
        '      headers: {',
        "        'content-type': 'application/json; charset=utf-8',",
        "        'x-acme-curator': 'active',",
        '      },',
        '    });',
        '  },',
        '};',
        '',
        'export const setup = (ctx: ModelsCatalogPluginContext): void => {',
        '  ctx.registerModelsTransform(TENANT_TRANSFORM_ID, tenantTransform);',
        '  ctx.registerModelsFormatter(ACME_FEED_FORMATTER_ID, acmeFeedFormatter);',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const built = await buildPluginArchive({
      configPath: join(pluginDir, 'floway.plugin.ts'),
      writeArchive: false,
    });
    expect(built.files).toEqual(['manifest.json', 'server/index.mjs']);

    const createUpstreamRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'custom',
        name: 'Curator Catalog Upstream',
        hue: 190,
        enabled: true,
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
        config: {
          baseUrl: 'https://curator-catalog.example.com',
          apiKey: 'sk-curator-catalog',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
        },
        manual_models: [
          {
            upstreamModelId: 'gpt-5.5',
            display_name: 'GPT 5.5',
            kind: 'generation',
            endpoints: { openaiResponses: {} },
            limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 32_768 },
          },
          {
            upstreamModelId: 'acme-pro-1',
            display_name: 'Acme Pro 1',
            kind: 'generation',
            endpoints: { openaiChatCompletions: {} },
            limits: { max_context_window_tokens: 200_000, max_output_tokens: 16_384 },
          },
          {
            upstreamModelId: 'acme-ultra-1',
            display_name: 'Acme Ultra 1',
            kind: 'generation',
            endpoints: { openaiChatCompletions: {} },
            limits: { max_context_window_tokens: 512_000, max_output_tokens: 16_384 },
          },
          {
            upstreamModelId: 'claude-sonnet-4',
            display_name: 'Claude Sonnet 4',
            kind: 'generation',
            endpoints: { anthropicMessages: {} },
            limits: { max_context_window_tokens: 200_000, max_output_tokens: 16_384 },
          },
        ],
      }),
    });
    expect(createUpstreamRes.status).toBe(201);

    const uploadRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
    expect(uploadRes.status).toBe(201);
    const report = await uploadRes.json() as PluginRuntimeReport;
    expect(report.id).toBe('acme.catalog-curator');
    expect(report.status).toBe('active');
    expect(report.serverStatus).toBe('active');
    expect(report.webStatus).toBe('not-provided');
    expect(report.diagnostics).toEqual([]);

    await withMockedFetch(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`Unexpected outbound fetch: ${url}`);
    }, async () => {
      const liteOpenAi = await harness.requestApp('/v1/models', {
        headers: {
          'x-api-key': apiKey.key,
          'x-acme-tier': 'lite',
          'x-acme-label-prefix': '[Acme]:',
        },
      });
      expect(liteOpenAi.status).toBe(200);
      const liteOpenAiBody = await liteOpenAi.json() as {
        first_id: string | null;
        last_id: string | null;
        data: Array<{ id: string; display_name: string }>;
      };
      expect(liteOpenAiBody.data.map(m => [m.id, m.display_name])).toEqual([
        ['claude-sonnet-4', '[Acme]:Claude Sonnet 4'],
        ['gpt-5.5', '[Acme]:GPT 5.5'],
      ]);
      expect(liteOpenAiBody.first_id).toBe('claude-sonnet-4');
      expect(liteOpenAiBody.last_id).toBe('gpt-5.5');

      const acmeHeaderFeed = await harness.requestApp('/v1/models', {
        headers: {
          'x-api-key': apiKey.key,
          'x-acme-tier': 'lite',
          'x-acme-label-prefix': '[Lite]:',
          'x-acme-catalog-format': 'v1',
        },
      });
      expect(acmeHeaderFeed.status).toBe(200);
      expect(acmeHeaderFeed.headers.get('x-acme-curator')).toBe('active');
      expect(await acmeHeaderFeed.json()).toEqual({
        schema: 'acme.catalog.v1',
        pluginId: 'acme.catalog-curator',
        hits: 2,
        marker: 'acme.catalog-curator:2',
        tenant: user.username,
        apiKeyId: apiKey.id,
        total: 2,
        models: [
          { id: 'claude-sonnet-4', label: '[Lite]:Claude Sonnet 4', contextWindow: 200_000, upstreams: ['Curator Catalog Upstream'] },
          { id: 'gpt-5.5', label: '[Lite]:GPT 5.5', contextWindow: 1_000_000, upstreams: ['Curator Catalog Upstream'] },
        ],
      });

      const disableRes = await harness.requestApp('/api/plugins/acme.catalog-curator', {
        method: 'PATCH',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);

      const afterDisable = await harness.requestApp('/v1/models', {
        headers: {
          'x-api-key': apiKey.key,
          'x-acme-tier': 'lite',
          'x-acme-catalog-format': 'v1',
        },
      });
      expect(afterDisable.status).toBe(200);
      expect(afterDisable.headers.get('x-acme-curator')).toBeNull();
      const afterDisableBody = await afterDisable.json() as { object: string; data: Array<{ id: string }> };
      expect(afterDisableBody.object).toBe('list');
      expect(afterDisableBody.data.map(m => m.id).toSorted()).toEqual([
        'acme-pro-1',
        'acme-ultra-1',
        'claude-sonnet-4',
        'gpt-5.5',
      ]);

      const reenableRes = await harness.requestApp('/api/plugins/acme.catalog-curator', {
        method: 'PATCH',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      expect(reenableRes.status).toBe(200);

      const afterReenable = await harness.requestApp('/v1/models', {
        headers: {
          'x-api-key': apiKey.key,
          'x-acme-catalog-format': 'v1',
        },
      });
      expect(afterReenable.status).toBe(200);
      expect(afterReenable.headers.get('x-acme-curator')).toBe('active');

      const uninstallRes = await harness.requestApp('/api/plugins/acme.catalog-curator', {
        method: 'DELETE',
        headers: { 'x-floway-admin-key': adminKey },
      });
      expect(uninstallRes.status).toBe(200);

      const afterUninstall = await harness.requestApp('/v1/models', {
        headers: {
          'x-api-key': apiKey.key,
          'x-acme-tier': 'lite',
          'x-acme-catalog-format': 'v1',
        },
      });
      expect(afterUninstall.status).toBe(200);
      expect(afterUninstall.headers.get('x-acme-curator')).toBeNull();
      const afterUninstallBody = await afterUninstall.json() as { object: string; data: Array<{ id: string }> };
      expect(afterUninstallBody.object).toBe('list');
      expect(afterUninstallBody.data.map(m => m.id).toSorted()).toEqual([
        'acme-pro-1',
        'acme-ultra-1',
        'claude-sonnet-4',
        'gpt-5.5',
      ]);
    });
  });
  test('executes a compiled plugin exercising full ctx.kv and ctx.files surface and uninstall cascade end-to-end', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-storage-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-storage-src-');
    const pluginDir = join(workspaceRoot, 'acme-storage');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, apiKey } = await harness.setupAppTest({ upstream: null });

    initPluginProject(pluginDir, {
      id: 'acme.storage-e2e',
      kind: 'acme-storage',
      displayName: 'Acme Storage E2E',
    });

    const serverPath = join(pluginDir, 'src/server/index.ts');
    const originalServerSrc = await readFile(serverPath, 'utf8');
    const patchedServerSrc = originalServerSrc
      .replace(
        "import { compose } from '@floway-dev/pipeline';",
        "import { compose, defineSpace, defineStep, required } from '@floway-dev/pipeline';",
      )
      .replace(
        'const pipelines = {',
        [
          'let storageCtx: Pick<ServerPluginContext<AnyUpstreamControlPlaneRegistration>, \'kv\' | \'files\'> | null = null;',
          '',
          'const storageSpace = defineSpace<{',
          '  \'storage.window\': number;',
          '  \'storage.ledger\': string;',
          '  \'storage.snapshot\': string;',
          '  \'storage.deleted\': string;',
          '}>();',
          '',
          'const readStreamText = async (stream: ReadableStream<Uint8Array>): Promise<string> => {',
          '  const reader = stream.getReader();',
          '  const chunks: Uint8Array[] = [];',
          '  let total = 0;',
          '  for (;;) {',
          '    const { value, done } = await reader.read();',
          '    if (done) break;',
          '    chunks.push(value);',
          '    total += value.byteLength;',
          '  }',
          '  const out = new Uint8Array(total);',
          '  let offset = 0;',
          '  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }',
          '  return new TextDecoder().decode(out);',
          '};',
          '',
          'const recordStorageStage = defineStep({',
          '  name: \'acme-storage:record-storage\',',
          '  request: {',
          '    needs: {},',
          '    provides: {',
          '      \'storage.window\': required<number>(),',
          '      \'storage.ledger\': required<string>(),',
          '      \'storage.snapshot\': required<string>(),',
          '      \'storage.deleted\': required<string>(),',
          '    },',
          '  },',
          '  execute: async (req, scope) => {',
          '    const { kv, files } = storageCtx!;',
          '    const windowCount = await kv.increment(\'window:main\', 1, { ttlMs: 60_000, ttlMode: \'create-only\' });',
          '',
          '    let ledgerSummary = \'\';',
          '    const created = await kv.setIfAbsent(\'ledger:main\', { total: 1, lastWindow: windowCount }, { ttlMs: 60_000 });',
          '    if (created.ok) {',
          '      ledgerSummary = `v${created.version}:total=1`;',
          '    } else {',
          '      for (let attempt = 0; attempt < 4; attempt += 1) {',
          '        const current = await kv.get<{ total: number; lastWindow: number }>(\'ledger:main\');',
          '        if (current === null) continue;',
          '        const next = { total: current.value.total + 1, lastWindow: windowCount };',
          '        const updated = await kv.compareAndSet(\'ledger:main\', current.version, next);',
          '        if (updated.ok) {',
          '          ledgerSummary = `v${updated.version}:total=${next.total}`;',
          '          break;',
          '        }',
          '      }',
          '    }',
          '    const listedLedgers = await kv.list<{ total: number }>({ prefix: \'ledger:\', limit: 10 });',
          '    ledgerSummary = `${ledgerSummary}:list=${listedLedgers.items.length}:more=${listedLedgers.nextCursor !== null}`;',
          '',
          '    const prevHead = await files.head(\'snapshots/latest.json\');',
          '    const prevStream = prevHead ? await files.getStream(\'snapshots/latest.json\') : null;',
          '    const prevLabel = prevStream ? (JSON.parse(await readStreamText(prevStream.body)) as { count: number }).count : \'none\';',
          '    const payloadBytes = new TextEncoder().encode(JSON.stringify({ count: windowCount, prev: prevLabel }));',
          '    await files.putStream(\'snapshots/latest.json\', new ReadableStream<Uint8Array>({',
          '      start(controller) {',
          '        controller.enqueue(payloadBytes.subarray(0, 5));',
          '        controller.enqueue(payloadBytes.subarray(5));',
          '        controller.close();',
          '      },',
          '    }), {',
          '      contentType: \'application/json\',',
          '      ttlMs: 60_000,',
          '    });',
          '    const rangeSlice = await files.get(\'snapshots/latest.json\', { range: { offset: 0, length: 9 } });',
          '    const rangeHead = rangeSlice ? `${new TextDecoder().decode(rangeSlice.data)}/${rangeSlice.sizeBytes}` : \'missing\';',
          '    const listedFiles = await files.list({ prefix: \'snapshots/\', limit: 10 });',
          '    await files.put(\'temp/scratch.txt\', \'tmp\');',
          '    const deletedFirst = await files.delete(\'temp/scratch.txt\');',
          '    const deletedSecond = await files.delete(\'temp/scratch.txt\');',
          '',
          '    return await scope.next({',
          '      ...req,',
          '      \'storage.window\': windowCount,',
          '      \'storage.ledger\': ledgerSummary,',
          '      \'storage.snapshot\': `prev=${prevLabel};files=${listedFiles.items.length};range=${rangeHead}`,',
          '      \'storage.deleted\': `${deletedFirst},${deletedSecond}`,',
          '    });',
          '  },',
          '});',
          '',
          'const pipelines = {',
        ].join('\n'),
      )
      .replace(
        'spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],',
        'spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions, storageSpace],',
      )
      .replace(
        '    stages: [\n      createBuildHttpRequestStage(\'openaiChatCompletions\', {\n        name: `acme.storage-e2e:acme-storage:${PROTOCOL_OPS.openaiChatCompletions.slug}:build-http-request`,\n        build: ({ upstream, model, payload }) => {',
        [
          '    stages: [',
          '      recordStorageStage,',
          '      createBuildHttpRequestStage(\'openaiChatCompletions\', {',
          '        name: `acme.storage-e2e:acme-storage:${PROTOCOL_OPS.openaiChatCompletions.slug}:build-http-request`,',
          '        needs: {',
          '          \'storage.window\': required<number>(),',
          '          \'storage.ledger\': required<string>(),',
          '          \'storage.snapshot\': required<string>(),',
          '          \'storage.deleted\': required<string>(),',
          '        },',
          '        consumes: [\'storage.window\', \'storage.ledger\', \'storage.snapshot\', \'storage.deleted\'] as const,',
          '        build: ({ upstream, model, payload, \'storage.window\': count, \'storage.ledger\': ledger, \'storage.snapshot\': snapshot, \'storage.deleted\': deleted }) => {',
        ].join('\n'),
      )
      .replace(
        'headers: buildHeaders(config),',
        'headers: [...buildHeaders(config), [\'x-plugin-window\', String(count)], [\'x-plugin-ledger\', ledger], [\'x-plugin-snapshot\', snapshot], [\'x-plugin-deleted\', deleted]],',
      )
      .replace(
        'export const setup = (ctx: ServerPluginContext<AnyUpstreamControlPlaneRegistration>): void => {\n  ctx.registerUpstream(controlPlaneRegistration);\n};',
        [
          'export const setup = (ctx: ServerPluginContext<AnyUpstreamControlPlaneRegistration>): void => {',
          '  storageCtx = { kv: ctx.kv, files: ctx.files };',
          '  ctx.registerUpstream(controlPlaneRegistration);',
          '};',
        ].join('\n'),
      );
    await writeFile(serverPath, patchedServerSrc, 'utf8');

    const built = await buildPluginArchive({
      configPath: join(pluginDir, 'floway.plugin.ts'),
      writeArchive: false,
    });

    const validateRes = await uploadPluginOctetStream(adminKey, built.archiveBytes, '/api/plugins/validate');
    expect(validateRes.status).toBe(200);
    const validateReport = await validateRes.json() as PluginRuntimeReport;
    expect(validateReport.status).toBe('active');

    const installRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.status).toBe('active');

    const createUpstreamRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'acme.storage-e2e:acme-storage',
        name: 'Acme Storage Account',
        hue: 190,
        enabled: true,
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
        config: {
          baseUrl: 'https://acme-storage.example.com/v1',
          apiKey: 'sk-acme-storage',
        },
        manual_models: [
          {
            upstreamModelId: 'storage-chat-1',
            endpoints: { openaiChatCompletions: {} },
          },
        ],
      }),
    });
    expect(createUpstreamRes.status).toBe(201);
    const createdUpstream = await createUpstreamRes.json() as { id: string };

    const seenHeaders: Array<{
      window: string | null;
      ledger: string | null;
      snapshot: string | null;
      deleted: string | null;
    }> = [];

    await withMockedFetch(async request => {
      seenHeaders.push({
        window: request.headers.get('x-plugin-window'),
        ledger: request.headers.get('x-plugin-ledger'),
        snapshot: request.headers.get('x-plugin-snapshot'),
        deleted: request.headers.get('x-plugin-deleted'),
      });
      return sseResponse([
        {
          data: {
            id: 'chatcmpl-storage',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'storage-chat-1',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          },
        },
        { data: '[DONE]' },
      ]);
    }, async () => {
      const sendChat = () =>
        harness.requestApp('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'storage-chat-1',
            stream: true,
            messages: [{ role: 'user', content: 'ping' }],
          }),
        });

      expect((await sendChat()).status).toBe(200);
      expect((await sendChat()).status).toBe(200);
    });

    expect(seenHeaders).toEqual([
      {
        window: '1',
        ledger: 'v1:total=1:list=1:more=false',
        snapshot: `prev=none;files=1;range={"count":/${JSON.stringify({ count: 1, prev: 'none' }).length}`,
        deleted: 'true,false',
      },
      {
        window: '2',
        ledger: 'v2:total=2:list=1:more=false',
        snapshot: `prev=1;files=1;range={"count":/${JSON.stringify({ count: 2, prev: 1 }).length}`,
        deleted: 'true,false',
      },
    ]);

    const repo = getRepo();
    const fileStore = getFileStore();
    const storedBeforeDelete = await repo.pluginStorage.fileGet('acme.storage-e2e', 'snapshots/latest.json', Date.now());
    expect(storedBeforeDelete).not.toBeNull();
    expect(await fileStore.get(storedBeforeDelete!.storageKey)).not.toBeNull();

    const deleteUpstreamRes = await harness.requestApp(`/api/upstreams/${encodeURIComponent(createdUpstream.id)}`, {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(deleteUpstreamRes.status).toBe(200);

    const deletePluginRes = await harness.requestApp('/api/plugins/acme.storage-e2e', {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(deletePluginRes.status).toBe(200);

    expect(await repo.pluginStorage.kvList('acme.storage-e2e', { limit: 100 }, 0)).toEqual({ items: [], nextCursor: null });
    expect(await repo.pluginStorage.fileList('acme.storage-e2e', { limit: 100 }, 0)).toEqual({ items: [], nextCursor: null });
    expect(await fileStore.get(storedBeforeDelete!.storageKey)).toBeNull();
  });

  test('builds, validates, installs, and runs a server-only customModelMetadata plugin alongside floway.builtin.custom without split-brain', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-meta-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-meta-src-');
    const pluginDir = join(workspaceRoot, 'acme-vendor-enricher');
    await mkdir(join(pluginDir, 'src/server'), { recursive: true });

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey } = await harness.setupAppTest({ upstream: null });

    const writePluginConfig = async (version: string, includeMetadata: boolean) => {
      await writeFile(
        join(pluginDir, 'floway.plugin.ts'),
        [
          "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
          'export default defineFlowayPlugin({',
          "  id: 'acme.vendor-enricher',",
          "  name: { en: 'Acme Vendor Enricher', 'zh-Hans': 'Acme 供应商元数据' },",
          `  version: ${JSON.stringify(version)},`,
          "  description: 'Enriches Acme Aggregator model limits, modalities, and pricing',",
          "  author: 'Acme Corp',",
          `  contributions: ${includeMetadata ? '{ customModelMetadata: {} }' : '{}'},`,
          "  server: { entry: './src/server/index.ts' },",
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
    };

    const writePluginServer = async (includeMetadata: boolean) => {
      await writeFile(
        join(pluginDir, 'src/server/index.ts'),
        [
          'import type {',
          '  CustomModelMetadataContext,',
          '  CustomModelMetadataEnricher,',
          '  CustomModelMetadataEntry,',
          '  ServerPluginContext,',
          "} from '@floway-dev/plugin-sdk';",
          "import { parseNonNegativeDecimalString, tokenBasePricing, type PriceVector } from '@floway-dev/pricing';",
          'import {',
          '  isRecord,',
          '  reconcileGenerationForEndpoints,',
          '  type InputModality,',
          '  type Modality,',
          '  type UpstreamModelConfig,',
          "} from '@floway-dev/upstream-shared';",
          '',
          'interface SupplementalEntry {',
          '  readonly display_name: string;',
          '  readonly context_length: number;',
          '  readonly max_output_tokens?: number;',
          '  readonly input_modalities?: readonly InputModality[];',
          '  readonly output_modalities?: readonly Modality[];',
          '  readonly prompt_per_1m: string;',
          '  readonly completion_per_1m?: string;',
          '}',
          '',
          'interface CachedTable {',
          '  readonly models: Readonly<Record<string, SupplementalEntry>>;',
          '}',
          '',
          'const FALLBACK_CATALOG: Readonly<Record<string, SupplementalEntry>> = {',
          "  'acme/nova-pro': {",
          "    display_name: 'Acme Nova Pro',",
          '    context_length: 200_000,',
          '    max_output_tokens: 16_384,',
          "    input_modalities: ['text', 'image'],",
          "    output_modalities: ['text'],",
          "    prompt_per_1m: '2.50',",
          "    completion_per_1m: '10.00',",
          '  },',
          "  'text-embedding-3-small': {",
          "    display_name: 'Text Embedding 3 Small',",
          '    context_length: 8_192,',
          "    prompt_per_1m: '0.02',",
          '  },',
          '};',
          '',
          'const parseRates = (raw: unknown): PriceVector | undefined => {',
          '  if (!isRecord(raw)) return undefined;',
          '  const rates: PriceVector = {};',
          "  if (typeof raw.prompt_per_1m === 'string') {",
          "    rates.input_tokens = parseNonNegativeDecimalString(raw.prompt_per_1m, 'prompt_per_1m');",
          '  }',
          "  if (typeof raw.completion_per_1m === 'string') {",
          "    rates.output_tokens = parseNonNegativeDecimalString(raw.completion_per_1m, 'completion_per_1m');",
          '  }',
          "  if (typeof raw.cache_read_per_1m === 'string') {",
          "    rates.input_cache_read_tokens = parseNonNegativeDecimalString(raw.cache_read_per_1m, 'cache_read_per_1m');",
          '  }',
          '  return Object.keys(rates).length > 0 ? rates : undefined;',
          '};',
          '',
          'const enrichFromRaw = (entry: CustomModelMetadataEntry): UpstreamModelConfig => {',
          '  const { model, rawItem } = entry;',
          '  if (!isRecord(rawItem)) return model;',
          "  const displayName = typeof rawItem.acme_display_name === 'string' && rawItem.acme_display_name.trim().length > 0",
          '    ? rawItem.acme_display_name.trim()',
          '    : undefined;',
          "  const contextLength = typeof rawItem.acme_context_length === 'number' && Number.isInteger(rawItem.acme_context_length)",
          '    ? rawItem.acme_context_length',
          '    : undefined;',
          "  const maxOutput = typeof rawItem.acme_max_output_tokens === 'number' && Number.isInteger(rawItem.acme_max_output_tokens)",
          '    ? rawItem.acme_max_output_tokens',
          '    : undefined;',
          '  const rates = parseRates(rawItem.acme_pricing);',
          '  const inputModalities = Array.isArray(rawItem.acme_modalities)',
          "    ? rawItem.acme_modalities.filter((m): m is InputModality => m === 'text' || m === 'image' || m === 'audio')",
          '    : [];',
          '  const outputModalities = Array.isArray(rawItem.acme_output_modalities)',
          "    ? rawItem.acme_output_modalities.filter((m): m is Modality => m === 'text' || m === 'image')",
          '    : [];',
          "  const generation = model.kind === 'generation' && (inputModalities.length > 0 || outputModalities.length > 0)",
          '    ? reconcileGenerationForEndpoints({',
          '        ...model.generation,',
          '        modalities: {',
          "          input: inputModalities.length > 0 ? inputModalities : ['text'],",
          "          output: outputModalities.length > 0 ? outputModalities : ['text'],",
          '        },',
          '      }, model.endpoints)',
          '    : model.generation;',
          '  if (displayName === undefined && contextLength === undefined && maxOutput === undefined && rates === undefined && generation === model.generation) {',
          '    return model;',
          '  }',
          '  return {',
          '    ...model,',
          '    ...(displayName !== undefined ? { display_name: displayName } : {}),',
          '    ...(contextLength !== undefined || maxOutput !== undefined',
          '      ? {',
          '          limits: {',
          '            ...(model.limits ?? {}),',
          '            ...(contextLength !== undefined ? { max_context_window_tokens: contextLength } : {}),',
          '            ...(maxOutput !== undefined ? { max_output_tokens: maxOutput } : {}),',
          '          },',
          '        }',
          '      : {}),',
          '    ...(rates !== undefined ? { pricing: tokenBasePricing(rates) } : {}),',
          "    ...(model.kind === 'generation' && generation !== undefined ? { generation } : {}),",
          '  };',
          '};',
          '',
          'const enrichCatalog: CustomModelMetadataEnricher = async (',
          '  entries: readonly CustomModelMetadataEntry[],',
          '  ctx: CustomModelMetadataContext,',
          ') => {',
          '  if (!(ctx.signal instanceof AbortSignal)) {',
          "    throw new Error('Expected AbortSignal on CustomModelMetadataContext');",
          '  }',
          '  const cacheKey = `catalog:${ctx.upstreamId}`;',
          '  const cached = await ctx.kv.get<CachedTable>(cacheKey);',
          "  const cacheState = cached !== null ? 'hit' : 'miss';",
          '  const table: CachedTable = cached !== null ? cached.value : { models: FALLBACK_CATALOG };',
          '  if (cached === null) {',
          '    await ctx.kv.set(cacheKey, table, { ttlMs: 600_000 });',
          '  }',
          '  return entries.map(rawEntry => {',
          '    const model = enrichFromRaw(rawEntry);',
          '    const entry = table.models[model.upstreamModelId];',
          '    if (entry === undefined) return model;',
          '    const rates: PriceVector = {',
          "      input_tokens: parseNonNegativeDecimalString(entry.prompt_per_1m, 'prompt_per_1m'),",
          '      ...(entry.completion_per_1m !== undefined',
          "        ? { output_tokens: parseNonNegativeDecimalString(entry.completion_per_1m, 'completion_per_1m') }",
          '        : {}),',
          '    };',
          "    const generation = model.kind === 'generation' && model.generation === undefined && entry.input_modalities !== undefined",
          '      ? reconcileGenerationForEndpoints({',
          '          modalities: {',
          '            input: entry.input_modalities,',
          "            output: entry.output_modalities ?? ['text'],",
          '          },',
          '        }, model.endpoints)',
          '      : model.generation;',
          '    return {',
          '      ...model,',
          '      display_name: model.display_name ?? `${entry.display_name} (${cacheState})`,',
          '      limits: {',
          '        ...(model.limits ?? {}),',
          '        ...(model.limits?.max_context_window_tokens === undefined ? { max_context_window_tokens: entry.context_length } : {}),',
          '        ...(model.limits?.max_output_tokens === undefined && entry.max_output_tokens !== undefined',
          '          ? { max_output_tokens: entry.max_output_tokens }',
          '          : {}),',
          '      },',
          '      pricing: model.pricing ?? tokenBasePricing(rates),',
          "      ...(model.kind === 'generation' && generation !== undefined ? { generation } : {}),",
          '    };',
          '  });',
          '};',
          '',
          'export const setup = (ctx: ServerPluginContext): void => {',
          ...(includeMetadata ? ['  ctx.registerCustomModelMetadata(enrichCatalog);'] : ['  void ctx;', '  void enrichCatalog;']),
          '};',
          '',
        ].join('\n'),
        'utf8',
      );
    };

    const configPath = join(pluginDir, 'floway.plugin.ts');
    await writePluginConfig('0.1.0', true);
    await writePluginServer(true);

    const builtV1 = await buildPluginArchive({ configPath, writeArchive: false });
    expect(builtV1.files).toEqual(['manifest.json', 'server/index.mjs']);

    const validateRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes, '/api/plugins/validate');
    expect(validateRes.status).toBe(200);
    const validateReport = await validateRes.json() as PluginRuntimeReport;
    expect(validateReport.status).toBe('active');
    expect(validateReport.serverStatus).toBe('active');
    expect(validateReport.webStatus).toBe('not-provided');

    const installRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.status).toBe('active');
    expect(installReport.inUse).toEqual([]);

    const createUpstreamRes = await harness.requestApp('/api/upstreams', {
      method: 'POST',
      headers: {
        'x-floway-admin-key': adminKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'custom',
        name: 'Acme Aggregator Upstream',
        hue: 220,
        enabled: false,
        proxy_fallback_list: MOCKED_FETCH_EGRESS,
        config: {
          baseUrl: 'https://acme-agg.example.com',
          apiKey: 'sk-acme-agg',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: true, authStyle: 'bearer' },
          metadataProviders: ['acme.vendor-enricher'],
        },
      }),
    });
    expect(createUpstreamRes.status).toBe(201);
    const createdUpstream = await createUpstreamRes.json() as { id: string };

    const upstreamModelsPayload = {
      object: 'list',
      data: [
        {
          id: 'acme/vision-raw',
          acme_display_name: 'Acme Vision Raw',
          acme_context_length: 128_000,
          acme_max_output_tokens: 8_192,
          acme_modalities: ['text', 'image'],
          acme_output_modalities: ['text'],
          acme_pricing: { prompt_per_1m: '3.00', completion_per_1m: '12.00', cache_read_per_1m: '0.30' },
        },
        { id: 'acme/nova-pro' },
        { id: 'text-embedding-3-small' },
      ],
    };

    type ListModelsPayload = {
      data: Array<Record<string, unknown>>;
      modelsCache: { modelCount: number };
    };

    await withMockedFetch(
      () => Response.json(upstreamModelsPayload),
      async () => {
        const listRes = await harness.requestApp(`/api/upstreams/${createdUpstream.id}/list-models`, {
          method: 'POST',
          headers: { 'x-floway-admin-key': adminKey },
        });
        expect(listRes.status).toBe(200);
        const body = await listRes.json() as ListModelsPayload;
        expect(body.data).toHaveLength(3);
        expect(body.modelsCache.modelCount).toBe(3);

        const byId = new Map(body.data.map(m => [m.upstreamModelId as string, m]));
        expect(byId.get('acme/vision-raw')).toMatchObject({
          display_name: 'Acme Vision Raw',
          limits: { max_context_window_tokens: 128_000, max_output_tokens: 8_192 },
          generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
          pricing: {
            entries: [{
              rates: {
                input_tokens: '0.000003',
                output_tokens: '0.000012',
                input_cache_read_tokens: '0.0000003',
              },
            }],
          },
        });
        expect(byId.get('acme/nova-pro')).toMatchObject({
          display_name: 'Acme Nova Pro (miss)',
          limits: { max_context_window_tokens: 200_000, max_output_tokens: 16_384 },
          generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
          pricing: { entries: [{ rates: { input_tokens: '0.0000025', output_tokens: '0.00001' } }] },
        });
        expect(byId.get('text-embedding-3-small')).toMatchObject({
          kind: 'embedding',
          display_name: 'Text Embedding 3 Small (miss)',
          limits: { max_context_window_tokens: 8_192 },
          pricing: { entries: [{ rates: { input_tokens: '0.00000002' } }] },
        });

        const deleteBlocked = await harness.requestApp('/api/plugins/acme.vendor-enricher', {
          method: 'DELETE',
          headers: { 'x-floway-admin-key': adminKey },
        });
        expect(deleteBlocked.status).toBe(409);
        const deleteBlockedBody = await deleteBlocked.json() as { inUse: Array<{ contributionId: string }> };
        expect(deleteBlockedBody.inUse[0]?.contributionId).toBe('acme.vendor-enricher');

        await writePluginConfig('0.2.0', false);
        await writePluginServer(false);
        const builtBreakingV2 = await buildPluginArchive({ configPath, writeArchive: false });
        const breakingUpdate = await uploadPluginOctetStream(adminKey, builtBreakingV2.archiveBytes);
        expect(breakingUpdate.status).toBe(409);

        const customBuilt = await buildBuiltinPluginArchive('custom', { writeArchive: false });
        const customInstall = await uploadPluginOctetStream(adminKey, customBuilt.archiveBytes);
        expect(customInstall.status).toBe(201);
        expect(upstreamRegistry.getPluginOwner('custom')).toBe('floway.builtin.custom');

        const afterCustomOverride = await harness.requestApp(`/api/upstreams/${createdUpstream.id}/list-models`, {
          method: 'POST',
          headers: { 'x-floway-admin-key': adminKey },
        });
        const afterCustomText = await afterCustomOverride.text();
        expect(afterCustomOverride.status, afterCustomText).toBe(200);
        const afterCustomBody = JSON.parse(afterCustomText) as ListModelsPayload;
        const afterById = new Map(afterCustomBody.data.map(m => [m.upstreamModelId as string, m]));
        expect(afterById.get('acme/vision-raw')?.display_name).toBe('Acme Vision Raw');
        expect(afterById.get('acme/nova-pro')?.display_name).toBe('Acme Nova Pro (hit)');
        expect(afterById.get('text-embedding-3-small')?.display_name).toBe('Text Embedding 3 Small (hit)');
      },
    );
  });

  test('compiles and executes a standard-tier plugin declaring controlRoutes + panel backed by ctx.kv', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-ext-cache-');
    const pluginDir = await makeTempDir('floway-e2e-ext-src-');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, adminSession } = await harness.setupAppTest({ upstream: null });

    await mkdir(join(pluginDir, 'src/server'), { recursive: true });
    await mkdir(join(pluginDir, 'src/web/locales'), { recursive: true });

    await writeFile(
      join(pluginDir, 'floway.plugin.ts'),
      [
        "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
        'export default defineFlowayPlugin({',
        "  id: 'acme.ops-console',",
        "  name: 'Acme Ops Console',",
        "  version: '1.0.0',",
        "  description: 'Ops console backed by scoped KV storage',",
        '  contributions: {',
        '    controlRoutes: {},',
        "    panel: { title: { en: 'Ops Console', 'zh-Hans': '运维控制台' } },",
        '  },',
        "  server: { entry: './src/server/index.ts' },",
        '  web: {',
        "    entry: './src/web/index.tsx',",
        '    locales: {',
        "      en: './src/web/locales/en.ts',",
        "      'zh-Hans': './src/web/locales/zh-Hans.ts',",
        '    },',
        '  },',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      join(pluginDir, 'src/server/index.ts'),
      [
        "import { Hono } from 'hono';",
        "import type { PluginControlRoutesVars, ServerPluginContext } from '@floway-dev/plugin-sdk';",
        '',
        'export const setup = (ctx: ServerPluginContext): void => {',
        '  ctx.registerControlRoutes(',
        '    new Hono<{ Variables: PluginControlRoutesVars }>()',
        "      .get('/note', async c => {",
        "        const entry = await ctx.kv.get<{ text: string }>('note');",
        '        return c.json({',
        "          operator: c.get('auth').user.username,",
        '          text: entry?.value.text ?? null,',
        '          version: entry?.version ?? 0,',
        '        });',
        '      })',
        "      .post('/note', async c => {",
        '        const body = await c.req.json<{ text: string; expectedVersion?: number }>();',
        '        const res = body.expectedVersion === undefined || body.expectedVersion === 0',
        "          ? await ctx.kv.setIfAbsent('note', { text: body.text })",
        "          : await ctx.kv.compareAndSet('note', body.expectedVersion, { text: body.text });",
        "        if (!res.ok) return c.json({ error: 'CAS conflict' }, 409);",
        '        return c.json({ version: res.version }, 201);',
        '      }),',
        '  );',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      join(pluginDir, 'src/web/locales/en.ts'),
      "export default { countLabel: 'Operations Note' } as const;\n",
      'utf8',
    );
    await writeFile(
      join(pluginDir, 'src/web/locales/zh-Hans.ts'),
      "export default { countLabel: '运维备注' } as const;\n",
      'utf8',
    );
    await writeFile(
      join(pluginDir, 'src/web/index.tsx'),
      [
        "import type { PluginPanelProps, WebPluginContext } from '@floway-dev/plugin-sdk';",
        "import { createTypedTranslation, pluginLocaleNamespace, type FlattenCatalog } from '@floway-dev/web-i18n';",
        "import type localeEn from './locales/en.ts';",
        '',
        "const { useTranslation } = createTypedTranslation<FlattenCatalog<typeof localeEn>>(pluginLocaleNamespace('acme.ops-console'));",
        '',
        'function OpsPanel({ pluginId, apiBase }: PluginPanelProps) {',
        '  const { t } = useTranslation();',
        "  return <div data-plugin-id={pluginId} data-api-base={apiBase}>{t('countLabel')}</div>;",
        '}',
        '',
        'export const setup = (ctx: WebPluginContext): void => {',
        '  ctx.registerPanel({ component: OpsPanel });',
        '};',
        '',
      ].join('\n'),
      'utf8',
    );

    const built = await buildPluginArchive({
      configPath: join(pluginDir, 'floway.plugin.ts'),
      writeArchive: false,
    });

    const installRes = await uploadPluginOctetStream(adminKey, built.archiveBytes);
    expect(installRes.status).toBe(201);
    const report = await installRes.json() as PluginRuntimeReport;
    expect(report.status).toBe('active');
    expect(report.diagnostics).toEqual([]);

    const createNote = await harness.requestApp('/api/plugins/acme.ops-console/ext/note', {
      method: 'POST',
      headers: { 'x-floway-session': adminSession, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'v1' }),
    });
    expect(createNote.status).toBe(201);
    expect(await createNote.json()).toEqual({ version: 1 });

    const casOk = await harness.requestApp('/api/plugins/acme.ops-console/ext/note', {
      method: 'POST',
      headers: { 'x-floway-session': adminSession, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'v2', expectedVersion: 1 }),
    });
    expect(casOk.status).toBe(201);
    expect(await casOk.json()).toEqual({ version: 2 });

    const readAfter = await harness.requestApp('/api/plugins/acme.ops-console/ext/note', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(readAfter.status).toBe(200);
    expect(await readAfter.json()).toEqual({ operator: 'admin', text: 'v2', version: 2 });

    const webRuntimeRes = await harness.requestApp('/api/plugins/web-runtime', {
      headers: { 'x-floway-session': adminSession },
    });
    expect(webRuntimeRes.status).toBe(200);
    const webRuntime = await webRuntimeRes.json() as PluginWebRuntimeResponse;
    const webEntry = webRuntime.plugins.find(p => p.id === 'acme.ops-console');
    expect(webEntry?.contributions.panel).toEqual({
      title: { en: 'Ops Console', 'zh-Hans': '运维控制台' },
    });
    expect(webEntry?.contributions.controlRoutes).toEqual({ auth: 'admin' });
    expect(webEntry?.entryUrl).toBeTruthy();

    const bundleRes = await harness.requestApp(webEntry!.entryUrl!, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get('content-type')).toContain('text/javascript');
    expect(await bundleRes.text()).toContain('pluginLocaleNamespace');

    const enLocaleRes = await harness.requestApp(webEntry!.localeUrls.en!, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(enLocaleRes.status).toBe(200);
    expect(await enLocaleRes.json()).toEqual({ countLabel: 'Operations Note' });

    const zhLocaleRes = await harness.requestApp(webEntry!.localeUrls['zh-Hans']!, {
      headers: { 'x-floway-session': adminSession },
    });
    expect(zhLocaleRes.status).toBe(200);
    expect(await zhLocaleRes.json()).toEqual({ countLabel: '运维备注' });
  });

  test('executes a compiled multi-job scheduled plugin (acme.snapshot-cron) across interval-gated ticks, update pruning, and uninstall cleanup', { timeout: 30_000 }, async () => {
    const cacheDir = await makeTempDir('floway-e2e-jobs-cache-');
    const workspaceRoot = await makeTempDir('floway-e2e-jobs-src-');
    const pluginDir = join(workspaceRoot, 'acme-snapshot-cron');

    initPluginServerLoader(createNodePluginServerLoader(cacheDir));
    const { adminKey, repo } = await harness.setupAppTest({ upstream: null });
    const fileStore = getFileStore();

    await mkdir(join(pluginDir, 'src/server'), { recursive: true });
    const configPath = join(pluginDir, 'floway.plugin.ts');
    const writePluginFiles = async (opts: { readonly version: string; readonly includePrune: boolean }): Promise<void> => {
      const jobs = [
        "{ id: 'acme.snapshot-cron:rollup-digest', intervalMs: 60_000 }",
        ...(opts.includePrune
          ? ["{ id: 'acme.snapshot-cron:prune-markers', intervalMs: 300_000 }"]
          : []),
      ];
      await writeFile(
        configPath,
        [
          "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
          'export default defineFlowayPlugin({',
          "  id: 'acme.snapshot-cron',",
          "  name: 'Acme Snapshot Cron',",
          `  version: '${opts.version}',`,
          "  description: 'Rolls up pending KV events and prunes old archive markers.',",
          '  contributions: {',
          `    scheduledJobs: [${jobs.join(', ')}],`,
          '  },',
          "  server: { entry: './src/server/index.ts' },",
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      await writeFile(
        join(pluginDir, 'src/server/index.ts'),
        [
          "import { z } from 'zod';",
          "import type { ScheduledJobRunContext, ServerPluginContext } from '@floway-dev/plugin-sdk';",
          '',
          'const pendingEventSchema = z.object({ category: z.string().min(1), count: z.number().int().positive() });',
          '',
          'const runRollupDigest = async (runCtx: ScheduledJobRunContext): Promise<void> => {',
          '  if (runCtx.signal.aborted) return;',
          "  const { items: pending } = await runCtx.kv.list({ prefix: 'pending:' });",
          '  let totalWeight = 0;',
          '  for (const entry of pending) {',
          '    const parsed = pendingEventSchema.safeParse(entry.value);',
          '    totalWeight += parsed.success ? parsed.data.count : 1;',
          '    await runCtx.kv.delete(entry.key);',
          '  }',
          "  const rollupCount = await runCtx.kv.increment('stats:rollupCount', 1);",
          "  await runCtx.files.put('digests/latest.json', JSON.stringify({",
          '    pluginId: runCtx.pluginId,',
          '    rollupCount,',
          '    processedCount: pending.length,',
          '    totalWeight,',
          '    runtimeLocation: runCtx.runtimeLocation,',
          '    aborted: runCtx.signal.aborted,',
          "  }), { contentType: 'application/json', ttlMs: 86_400_000 });",
          '  await runCtx.files.put(`archive/marker-${rollupCount}.json`, JSON.stringify({ rollupCount }), {',
          "    contentType: 'application/json',",
          '    ttlMs: 7 * 86_400_000,',
          '  });',
          "  await runCtx.kv.set('stats:lastDigestMeta', {",
          '    pluginId: runCtx.pluginId,',
          '    rollupCount,',
          '    totalWeight,',
          '    runtimeLocation: runCtx.runtimeLocation,',
          '  });',
          '};',
          '',
          'const runPruneMarkers = async (runCtx: ScheduledJobRunContext): Promise<void> => {',
          '  if (runCtx.signal.aborted) return;',
          "  const { items: markers } = await runCtx.files.list({ prefix: 'archive/' });",
          '  const sorted = [...markers].sort((a, b) => (b.updatedAt - a.updatedAt) || b.key.localeCompare(a.key));',
          '  let deleted = 0;',
          '  for (const stale of sorted.slice(2)) {',
          '    if (await runCtx.files.delete(stale.key)) deleted += 1;',
          '  }',
          "  await runCtx.kv.set('stats:lastPruneMeta', {",
          '    pluginId: runCtx.pluginId,',
          '    scanned: markers.length,',
          '    deleted,',
          '    runtimeLocation: runCtx.runtimeLocation,',
          '  });',
          '};',
          '',
          'export const setup = (ctx: ServerPluginContext): void => {',
          "  ctx.registerScheduledJob('acme.snapshot-cron:rollup-digest', runRollupDigest);",
          ...(opts.includePrune
            ? ["  ctx.registerScheduledJob('acme.snapshot-cron:prune-markers', runPruneMarkers);"]
            : []),
          '};',
          '',
        ].join('\n'),
        'utf8',
      );
    };

    await writePluginFiles({ version: '0.1.0', includePrune: true });
    const builtV1 = await buildPluginArchive({ configPath, writeArchive: false });

    await writePluginFiles({ version: '0.2.0', includePrune: false });
    const builtV2 = await buildPluginArchive({ configPath, writeArchive: false });

    const validateRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes, '/api/plugins/validate');
    expect(validateRes.status).toBe(200);
    expect((await validateRes.json() as PluginRuntimeReport).status).toBe('active');

    const installRes = await uploadPluginOctetStream(adminKey, builtV1.archiveBytes);
    expect(installRes.status).toBe(201);
    const installReport = await installRes.json() as PluginRuntimeReport;
    expect(installReport.status).toBe('active');
    expect(installReport.serverStatus).toBe('active');

    const baseTime = Date.UTC(2026, 11, 30, 14, 0, 0);
    vi.useFakeTimers({ now: baseTime });

    await repo.pluginStorage.kvSet('acme.snapshot-cron', 'pending:a', JSON.stringify({ category: 'chat', count: 3 }), null, baseTime - 10_000);
    await repo.pluginStorage.kvSet('acme.snapshot-cron', 'pending:b', JSON.stringify({ category: 'embed', count: 2 }), null, baseTime - 5_000);
    for (const [idx, key] of ['archive/000-old.json', 'archive/001-old.json'].entries()) {
      const storageKey = `plugins/acme.snapshot-cron/files/${key}`;
      await fileStore.put(storageKey, new TextEncoder().encode('{}'));
      await repo.pluginStorage.filePut('acme.snapshot-cron', {
        key,
        storageKey,
        contentType: 'application/json',
        sizeBytes: 2,
        expiresAt: baseTime + 86_400_000,
        updatedAt: baseTime - (20_000 - idx * 5_000),
      });
    }

    const executePluginScheduledJob = createPluginScheduledJobExecutor({ repo, fileStore });

    await runScheduledMaintenance('NODE-1', () => {}, { executePluginScheduledJob });

    expect(await repo.pluginStorage.kvList('acme.snapshot-cron', { prefix: 'pending:', limit: 100 }, baseTime)).toEqual({
      items: [],
      nextCursor: null,
    });
    expect((await repo.pluginStorage.kvGet('acme.snapshot-cron', 'stats:rollupCount', baseTime))?.valueJson).toBe('1');
    expect(JSON.parse((await repo.pluginStorage.kvGet('acme.snapshot-cron', 'stats:lastDigestMeta', baseTime))!.valueJson)).toEqual({
      pluginId: 'acme.snapshot-cron',
      rollupCount: 1,
      totalWeight: 5,
      runtimeLocation: 'NODE-1',
    });
    expect(JSON.parse((await repo.pluginStorage.kvGet('acme.snapshot-cron', 'stats:lastPruneMeta', baseTime))!.valueJson)).toEqual({
      pluginId: 'acme.snapshot-cron',
      scanned: 3,
      deleted: 1,
      runtimeLocation: 'NODE-1',
    });

    const digestFile = await repo.pluginStorage.fileGet('acme.snapshot-cron', 'digests/latest.json', baseTime);
    expect(digestFile).not.toBeNull();
    expect(digestFile!.expiresAt).toBe(baseTime + 86_400_000);
    expect(JSON.parse(new TextDecoder().decode((await fileStore.get(digestFile!.storageKey))!))).toEqual({
      pluginId: 'acme.snapshot-cron',
      rollupCount: 1,
      processedCount: 2,
      totalWeight: 5,
      runtimeLocation: 'NODE-1',
      aborted: false,
    });
    expect((await repo.pluginStorage.fileList('acme.snapshot-cron', { prefix: 'archive/', limit: 100 }, baseTime)).items).toHaveLength(2);

    const tick2Time = baseTime + 60_000;
    vi.setSystemTime(tick2Time);
    await runScheduledMaintenance('NODE-2', () => {}, { executePluginScheduledJob });

    expect((await repo.pluginStorage.kvGet('acme.snapshot-cron', 'stats:rollupCount', tick2Time))?.valueJson).toBe('2');
    expect(JSON.parse((await repo.pluginStorage.kvGet('acme.snapshot-cron', 'stats:lastDigestMeta', tick2Time))!.valueJson)).toEqual({
      pluginId: 'acme.snapshot-cron',
      rollupCount: 2,
      totalWeight: 0,
      runtimeLocation: 'NODE-2',
    });
    const afterTick2Jobs = await repo.pluginScheduledJobs.listAll();
    expect(afterTick2Jobs.find(row => row.jobId === 'acme.snapshot-cron:rollup-digest')?.lastRunAt).toBe(tick2Time);
    expect(afterTick2Jobs.find(row => row.jobId === 'acme.snapshot-cron:prune-markers')?.lastRunAt).toBe(baseTime);

    const updateRes = await uploadPluginOctetStream(adminKey, builtV2.archiveBytes);
    expect(updateRes.status).toBe(200);
    expect(
      (await repo.pluginScheduledJobs.listAll())
        .filter(row => row.pluginId === 'acme.snapshot-cron')
        .map(row => row.jobId),
    ).toEqual(['acme.snapshot-cron:rollup-digest']);

    const uninstallRes = await harness.requestApp('/api/plugins/acme.snapshot-cron', {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(uninstallRes.status).toBe(200);
    expect((await repo.pluginScheduledJobs.listAll()).filter(row => row.pluginId === 'acme.snapshot-cron')).toEqual([]);
  });
});
