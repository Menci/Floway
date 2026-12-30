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
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import {
  createAppTestHarness,
  MOCKED_FETCH_EGRESS,
} from '@floway-dev/gateway-runtime/testing';
import { runScheduledMaintenance } from '@floway-dev/gateway-scheduled';
import { getFileStore } from '@floway-dev/platform';
import {
  buildPluginArchive,
  initPluginProject,
} from '@floway-dev/plugin-sdk';
import {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
} from '@floway-dev/plugin-sdk/repo';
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

  test('executes a compiled plugin using ctx.kv and ctx.files with TTL end-to-end', { timeout: 30_000 }, async () => {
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
          'let storageCtx: Pick<UpstreamPluginContext<AnyUpstreamControlPlaneRegistration>, \'kv\' | \'files\'> | null = null;',
          '',
          'const storageSpace = defineSpace<{',
          '  \'storage.count\': number;',
          '  \'storage.prev\': string;',
          '}>();',
          '',
          'const recordStorageStage = defineStep({',
          '  name: \'acme-storage:record-storage\',',
          '  request: {',
          '    needs: {},',
          '    provides: {',
          '      \'storage.count\': required<number>(),',
          '      \'storage.prev\': required<string>(),',
          '    },',
          '  },',
          '  execute: async (req, scope) => {',
          '    const count = await storageCtx!.kv.increment(\'req-count\', 1, { ttlMs: 5_000 });',
          '    const existingFile = await storageCtx!.files.get(\'last-body.txt\');',
          '    const prev = existingFile ? new TextDecoder().decode(existingFile.data) : \'none\';',
          '    await storageCtx!.files.put(\'last-body.txt\', `count=${count};prev=${prev}`, { ttlMs: 5_000 });',
          '    return await scope.next({ ...req, \'storage.count\': count, \'storage.prev\': prev });',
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
          '          \'storage.count\': required<number>(),',
          '          \'storage.prev\': required<string>(),',
          '        },',
          '        consumes: [\'storage.count\', \'storage.prev\'] as const,',
          '        build: ({ upstream, model, payload, \'storage.count\': count, \'storage.prev\': prev }) => {',
        ].join('\n'),
      )
      .replace(
        'headers: buildHeaders(config),',
        'headers: [...buildHeaders(config), [\'x-plugin-count\', String(count)], [\'x-plugin-prev\', prev]],',
      )
      .replace(
        'export const setup = (ctx: UpstreamPluginContext<AnyUpstreamControlPlaneRegistration>): void => {\n  ctx.registerUpstream(controlPlaneRegistration);\n};',
        [
          'export const setup = (ctx: UpstreamPluginContext<AnyUpstreamControlPlaneRegistration>): void => {',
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

    const seenHeaders: Array<{ count: string | null; prev: string | null }> = [];
    const baseTime = Date.UTC(2026, 11, 30, 12, 0, 0);
    vi.useFakeTimers({ now: baseTime });

    await withMockedFetch(async request => {
      seenHeaders.push({
        count: request.headers.get('x-plugin-count'),
        prev: request.headers.get('x-plugin-prev'),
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

      vi.advanceTimersByTime(5_000);
      expect((await sendChat()).status).toBe(200);
    });

    expect(seenHeaders).toEqual([
      { count: '1', prev: 'none' },
      { count: '2', prev: 'count=1;prev=none' },
      { count: '1', prev: 'none' },
    ]);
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
        "{ id: 'acme.snapshot-cron:rollup-digest', intervalMs: 60_000, description: 'Roll up pending KV events into digests/latest.json' }",
        ...(opts.includePrune
          ? ["{ id: 'acme.snapshot-cron:prune-markers', intervalMs: 300_000, description: 'Prune archive markers past retention cap' }"]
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
          "import type { ScheduledJobRunContext, ScheduledJobsPluginContext } from '@floway-dev/plugin-sdk';",
          '',
          'const pendingEventSchema = z.object({ category: z.string().min(1), count: z.number().int().positive() });',
          '',
          'const runRollupDigest = async (runCtx: ScheduledJobRunContext): Promise<void> => {',
          '  if (runCtx.signal.aborted) return;',
          "  const pending = await runCtx.kv.list({ prefix: 'pending:' });",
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
          "  const markers = await runCtx.files.list({ prefix: 'archive/' });",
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
          'export const setup = (ctx: ScheduledJobsPluginContext): void => {',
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
    expect(builtV1.manifest.hostCompat.server?.zod?.z).toBeTruthy();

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

    expect(await repo.pluginStorage.kvList('acme.snapshot-cron', { prefix: 'pending:' }, baseTime)).toEqual([]);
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
    expect((await repo.pluginStorage.fileList('acme.snapshot-cron', { prefix: 'archive/' }, baseTime))).toHaveLength(2);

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
    expect((await repo.pluginScheduledJobs.get('acme.snapshot-cron', 'acme.snapshot-cron:rollup-digest'))?.lastRunAt).toBe(tick2Time);
    expect((await repo.pluginScheduledJobs.get('acme.snapshot-cron', 'acme.snapshot-cron:prune-markers'))?.lastRunAt).toBe(baseTime);

    const updateRes = await uploadPluginOctetStream(adminKey, builtV2.archiveBytes);
    expect(updateRes.status).toBe(200);
    expect((await repo.pluginScheduledJobs.listByPlugin('acme.snapshot-cron')).map(row => row.jobId)).toEqual([
      'acme.snapshot-cron:rollup-digest',
    ]);

    const digestStorageKey = digestFile!.storageKey;
    const uninstallRes = await harness.requestApp('/api/plugins/acme.snapshot-cron', {
      method: 'DELETE',
      headers: { 'x-floway-admin-key': adminKey },
    });
    expect(uninstallRes.status).toBe(200);
    expect(await repo.pluginScheduledJobs.listByPlugin('acme.snapshot-cron')).toEqual([]);
    expect(await repo.pluginStorage.kvList('acme.snapshot-cron', {}, tick2Time)).toEqual([]);
    expect(await repo.pluginStorage.fileList('acme.snapshot-cron', {}, tick2Time)).toEqual([]);
    expect(await fileStore.get(digestStorageKey)).toBeNull();
  });
});
