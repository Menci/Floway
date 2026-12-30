import '@floway-dev/gateway-runtime/testing/setup';

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { createNodePluginServerLoader } from '../src/plugin-server-loader.ts';
import { createApp } from '@floway-dev/gateway';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
} from '@floway-dev/gateway-plugins';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { getRepo } from '@floway-dev/gateway-repo';
import {
  createAppTestHarness,
  MOCKED_FETCH_EGRESS,
} from '@floway-dev/gateway-runtime/testing';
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
import { withMockedFetch } from '@floway-dev/test-utils';
import { upstreamRegistry } from '@floway-dev/upstream';

const { app, pluginManager } = createApp();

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

  test('builds, audits, uploads, executes, disables, and uninstalls real server-only acme.catalog-curator .flwplg across all discovery surfaces', { timeout: 30_000 }, async () => {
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
        "      filters: [{ id: 'acme.catalog-curator:tenant-filter', order: 10 }],",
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
        '  ModelsCatalogFilter,',
        '  ModelsCatalogFormatter,',
        '  ModelsCatalogPluginContext,',
        '  ModelsCatalogRequestContext,',
        '  ModelsCatalogUser,',
        '  PublicModel,',
        '  PublicModelsResponse,',
        "} from '@floway-dev/plugin-sdk';",
        '',
        "const TENANT_FILTER_ID = 'acme.catalog-curator:tenant-filter';",
        "const ACME_FEED_FORMATTER_ID = 'acme.catalog-curator:acme-feed';",
        '',
        "const TIER_HEADER = 'x-acme-tier';",
        "const LABEL_PREFIX_HEADER = 'x-acme-label-prefix';",
        "const CATALOG_FORMAT_HEADER = 'x-acme-catalog-format';",
        '',
        'const isLiteTier = (ctx: ModelsCatalogRequestContext): boolean =>',
        "  ctx.headers.get(TIER_HEADER)?.trim().toLowerCase() === 'lite'",
        "  || ctx.url.searchParams.get('tier')?.trim().toLowerCase() === 'lite';",
        '',
        'const isRestrictedInLiteTier = (model: Readonly<PublicModel>): boolean => {',
        '  const normalizedId = model.id.toLowerCase();',
        "  return normalizedId.includes('pro') || normalizedId.includes('ultra');",
        '};',
        '',
        'const applyLabelPrefix = (model: Readonly<PublicModel>, prefix: string): PublicModel => ({',
        '  ...model,',
        '  display_name: `${prefix}${model.display_name}`,',
        '});',
        '',
        'const describeCaller = (user: ModelsCatalogUser, apiKey: ModelsCatalogApiKey) => ({',
        '  tenant: user.username,',
        '  apiKeyId: apiKey.id,',
        '});',
        '',
        'const tenantFilter: ModelsCatalogFilter = (models, ctx) => {',
        '  const lite = isLiteTier(ctx);',
        '  const labelPrefix = ctx.headers.get(LABEL_PREFIX_HEADER);',
        '  const hasPrefix = labelPrefix !== null && labelPrefix.length > 0;',
        '  if (!lite && !hasPrefix) return models;',
        '  const filtered = lite ? models.filter(model => !isRestrictedInLiteTier(model)) : models;',
        '  return hasPrefix ? filtered.map(model => applyLabelPrefix(model, labelPrefix)) : filtered;',
        '};',
        '',
        'const isAcmeFeedV1Request = (ctx: ModelsCatalogRequestContext): boolean =>',
        "  ctx.headers.get(CATALOG_FORMAT_HEADER)?.trim().toLowerCase() === 'v1'",
        "  || ctx.url.searchParams.get('format')?.trim().toLowerCase() === 'acme-v1';",
        '',
        'const acmeFeedFormatter: ModelsCatalogFormatter = {',
        '  match: isAcmeFeedV1Request,',
        '  format: (response: PublicModelsResponse, ctx: ModelsCatalogRequestContext): Response => {',
        '    const payload = {',
        "      schema: 'acme.catalog.v1',",
        '      ...describeCaller(ctx.user, ctx.apiKey),',
        '      total: response.data.length,',
        '      models: response.data.map(m => ({',
        '        id: m.id,',
        '        label: m.display_name,',
        '        contextWindow: m.limits.max_context_window_tokens ?? null,',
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
        '  ctx.registerModelsFilter(TENANT_FILTER_ID, tenantFilter);',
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
    expect(built.manifest.internalHostModules).toBeUndefined();

    const checked = await checkPluginArchive(built.archiveBytes);
    expect(checked.ok).toBe(true);
    expect(checked.archiveError).toBeNull();
    expect(checked.diagnostics).toEqual([]);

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
      if (new URL(url).hostname === 'raw.githubusercontent.com') {
        return new Response(null, { status: 404 });
      }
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

      const geminiHeaders = {
        'x-api-key': apiKey.key,
        'user-agent': 'google-genai-sdk/1.0.0',
      };
      const geminiLite = await harness.requestApp('/v1beta/models?tier=lite', {
        headers: geminiHeaders,
      });
      expect(geminiLite.status).toBe(200);
      const geminiLiteBody = await geminiLite.json() as { models: Array<{ baseModelId: string }> };
      expect(geminiLiteBody.models.map(m => m.baseModelId)).toEqual(['claude-sonnet-4', 'gpt-5.5']);

      const geminiProHidden = await harness.requestApp('/v1beta/models/acme-pro-1', {
        headers: { ...geminiHeaders, 'x-acme-tier': 'lite' },
      });
      expect(geminiProHidden.status).toBe(404);

      const geminiProVisible = await harness.requestApp('/v1beta/models/acme-pro-1', {
        headers: geminiHeaders,
      });
      expect(geminiProVisible.status).toBe(200);

      const codexLite = await harness.requestApp('/azure-api.codex/models?client_version=0.177.4', {
        headers: {
          'x-api-key': apiKey.key,
          'user-agent': 'codex_cli_rs/0.177.4 (Linux; x86_64)',
          'x-acme-tier': 'lite',
        },
      });
      expect(codexLite.status).toBe(200);
      const codexLiteBody = await codexLite.json() as { models: Array<{ slug: string }> };
      expect(codexLiteBody.models.map(m => m.slug)).toEqual(['claude-sonnet-4', 'gpt-5.5']);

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
        tenant: user.username,
        apiKeyId: apiKey.id,
        total: 2,
        models: [
          { id: 'claude-sonnet-4', label: '[Lite]:Claude Sonnet 4', contextWindow: 200_000 },
          { id: 'gpt-5.5', label: '[Lite]:GPT 5.5', contextWindow: 1_000_000 },
        ],
      });

      const acmeQueryFeed = await harness.requestApp('/v1beta/models?format=acme-v1&tier=lite', {
        headers: geminiHeaders,
      });
      expect(acmeQueryFeed.status).toBe(200);
      expect(acmeQueryFeed.headers.get('x-acme-curator')).toBe('active');
      expect((await acmeQueryFeed.json() as { schema: string; total: number })).toMatchObject({
        schema: 'acme.catalog.v1',
        total: 2,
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

      const afterReenable = await harness.requestApp('/v1/models?format=acme-v1', {
        headers: { 'x-api-key': apiKey.key },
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
});
