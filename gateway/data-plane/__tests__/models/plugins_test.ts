import { afterEach, describe, expect, test } from 'vitest';

import { modelsCatalogRegistry } from '../../src/models/registry.ts';
import {
  buildMockUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
} from '../test-utils/app.ts';
import { resetModelsCatalogRegistryForTesting } from '../testing.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { withMockedFetch } from '@floway-dev/test-utils';

afterEach(() => {
  resetModelsCatalogRegistryForTesting();
});

const seedMultiFormatCatalog = async () => {
  const { repo, apiKey: adminKey } = await setupAppTest({ upstream: null });
  await repo.modelAliases.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_catalog',
    name: 'Catalog Provider',
    config: {
      baseUrl: 'https://catalog.example.com',
      apiKey: 'sk-catalog',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [
      {
        upstreamModelId: 'gpt-5.5',
        kind: 'generation',
        endpoints: { openaiResponses: {} },
        limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 32_768 },
      },
      {
        upstreamModelId: 'claude-sonnet-4',
        display_name: 'Claude Sonnet 4',
        kind: 'generation',
        endpoints: { anthropicMessages: {} },
        limits: { max_context_window_tokens: 200_000, max_output_tokens: 16_384 },
      },
      {
        upstreamModelId: 'hidden-secret-model',
        display_name: 'Hidden Secret Model',
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        limits: { max_context_window_tokens: 128_000, max_output_tokens: 8_192 },
      },
    ],
  });

  const restrictedKey = {
    id: 'key_restricted',
    userId: adminKey.userId,
    name: 'Restricted Key',
    key: 'sk-floway-restricted',
    serverSecret: '11'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    deletedAt: null,
    dumpRetentionSeconds: null,
    enabled: true,
  };
  await repo.apiKeys.save(restrictedKey);

  return { repo, adminKey, restrictedKey };
};

describe('/v1/models plugin filters and formatters', () => {
  test('applies filters in (order, id) sequence uniformly across OpenAI, Claude Code, Gemini, Codex, Pi, OMP, and TypeSafe', async () => {
    const { adminKey, restrictedKey } = await seedMultiFormatCatalog();
    const callOrder: string[] = [];

    modelsCatalogRegistry.setPluginOverlay('plugin-b', {
      filters: [{
        id: 'plugin-b:reverse-when-requested',
        order: 10,
        filter: (models, ctx) => {
          callOrder.push('plugin-b:reverse-when-requested');
          return ctx.url.searchParams.get('reverse') === '1' ? [...models].reverse() : models;
        },
      }],
      formatters: [],
    });
    modelsCatalogRegistry.setPluginOverlay('plugin-a', {
      filters: [{
        id: 'plugin-a:hide-for-restricted-key',
        order: -5,
        filter: async (models, ctx) => {
          callOrder.push('plugin-a:hide-for-restricted-key');
          if (ctx.apiKey.id === restrictedKey.id) {
            return models.filter(model => model.id !== 'hidden-secret-model');
          }
          return models;
        },
      }],
      formatters: [],
    });

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'raw.githubusercontent.com') {
          return new Response(null, { status: 404 });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        // Default OpenAI superset: restricted key loses hidden-secret-model and edges update cleanly.
        const restrictedOpenAi = await requestAppWithWarmModels('/v1/models?reverse=1', {
          headers: { 'x-api-key': restrictedKey.key },
        });
        expect(restrictedOpenAi.status).toBe(200);
        const restrictedOpenAiBody = await restrictedOpenAi.json() as {
          first_id: string | null;
          last_id: string | null;
          data: Array<{ id: string }>;
        };
        expect(callOrder).toEqual(['plugin-a:hide-for-restricted-key', 'plugin-b:reverse-when-requested']);
        expect(restrictedOpenAiBody.data.map(m => m.id)).toEqual(['gpt-5.5', 'claude-sonnet-4']);
        expect(restrictedOpenAiBody.first_id).toBe('gpt-5.5');
        expect(restrictedOpenAiBody.last_id).toBe('claude-sonnet-4');

        // Unrestricted key still sees hidden-secret-model.
        const adminOpenAi = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(adminOpenAi.status).toBe(200);
        const adminIds = ((await adminOpenAi.json()) as { data: Array<{ id: string }> }).data.map(m => m.id);
        expect(adminIds).toContain('hidden-secret-model');

        // Claude Code format
        const claudeResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'claude-code/2.1.206' },
        });
        expect(claudeResp.status).toBe(200);
        const claudeBody = await claudeResp.json() as { data: Array<{ id: string }> };
        expect(claudeBody.data.map(m => m.id)).toEqual(['claude-sonnet-4', 'gpt-5.5[1m]']);

        // Gemini list and single-model info
        const geminiHeaders = {
          'x-api-key': restrictedKey.key,
          'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross',
        };
        const geminiList = await requestAppWithWarmModels('/v1beta/models', { headers: geminiHeaders });
        expect(geminiList.status).toBe(200);
        const geminiListBody = await geminiList.json() as { models: Array<{ baseModelId: string }> };
        expect(geminiListBody.models.map(m => m.baseModelId)).toEqual(['claude-sonnet-4', 'gpt-5.5']);

        const geminiHidden = await requestAppWithWarmModels('/v1beta/models/hidden-secret-model', {
          headers: geminiHeaders,
        });
        expect(geminiHidden.status).toBe(404);
        expect(await geminiHidden.json()).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });

        const geminiVisible = await requestAppWithWarmModels('/v1beta/models/claude-sonnet-4', {
          headers: geminiHeaders,
        });
        expect(geminiVisible.status).toBe(200);

        const geminiHiddenAdmin = await requestAppWithWarmModels('/v1beta/models/hidden-secret-model', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross' },
        });
        expect(geminiHiddenAdmin.status).toBe(200);

        // Codex catalog (also verifies untouched gpt-5.5 retains Codex catalog display_name fallback)
        const codexResp = await requestAppWithWarmModels('/azure-api.codex/models?client_version=0.177.4', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'codex_cli_rs/0.177.4 (Linux; x86_64)' },
        });
        expect(codexResp.status).toBe(200);
        const codexBody = await codexResp.json() as { models: Array<{ slug: string; display_name: string }> };
        expect(codexBody.models.map(m => m.slug)).toEqual(['claude-sonnet-4', 'gpt-5.5']);
        expect(codexBody.models.find(m => m.slug === 'gpt-5.5')?.display_name).toBe('GPT-5.5');

        // Pi, OMP, and TypeSafe formats
        const piResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'pi/1.1.0' },
        });
        expect(piResp.status).toBe(200);
        expect(((await piResp.json()) as { models: Array<{ id: string }> }).models.map(m => m.id)).toEqual([
          'claude-sonnet-4',
          'gpt-5.5',
        ]);

        const ompResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'omp/18.8.4' },
        });
        expect(ompResp.status).toBe(200);
        expect(((await ompResp.json()) as { models: Array<{ id: string }> }).models.map(m => m.id)).toEqual([
          'claude-sonnet-4',
          'gpt-5.5',
        ]);

        const typesafeResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'typesafe-sdk/0.7.5' },
        });
        expect(typesafeResp.status).toBe(200);
        expect(((await typesafeResp.json()) as { models: Array<{ name: string }> }).models.map(m => m.name)).toEqual([
          'claude-sonnet-4',
          'gpt-5.5',
        ]);
      },
    );
  });

  test('runs plugin formatters in (order, id) order ahead of built-in formatters with filtered catalog and falls through when unmatched', async () => {
    const { restrictedKey } = await seedMultiFormatCatalog();

    modelsCatalogRegistry.setPluginOverlay('plugin-filter', {
      filters: [{
        id: 'plugin-filter:hide-secret',
        order: 0,
        filter: models => models.filter(model => model.id !== 'hidden-secret-model'),
      }],
      formatters: [],
    });
    modelsCatalogRegistry.setPluginOverlay('plugin-fmt-b', {
      filters: [],
      formatters: [{
        id: 'plugin-fmt-b:later',
        order: 10,
        formatter: {
          match: ctx => ctx.headers.get('x-custom-client') === 'acme',
          format: () => Response.json({ winner: 'later' }),
        },
      }],
    });
    modelsCatalogRegistry.setPluginOverlay('plugin-fmt-a', {
      filters: [],
      formatters: [{
        id: 'plugin-fmt-a:winner',
        order: -1,
        formatter: {
          match: ctx => ctx.headers.get('x-custom-client') === 'acme' || ctx.url.searchParams.get('format') === 'acme',
          format: (catalog, ctx) => Response.json({
            winner: 'plugin-fmt-a:winner',
            apiKeyId: ctx.apiKey.id,
            userId: ctx.user.id,
            firstId: catalog.first_id,
            lastId: catalog.last_id,
            ids: catalog.data.map(model => model.id),
          }, {
            headers: { 'x-formatted-by': 'plugin-fmt-a' },
          }),
        },
      }],
    });

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        // Matches ahead of Gemini built-in formatter when custom header is present.
        const customResp = await requestAppWithWarmModels('/v1beta/models', {
          headers: {
            'x-api-key': restrictedKey.key,
            'user-agent': 'google-genai-sdk/1.0.0',
            'x-custom-client': 'acme',
          },
        });
        expect(customResp.status).toBe(200);
        expect(customResp.headers.get('x-formatted-by')).toBe('plugin-fmt-a');
        expect(await customResp.json()).toEqual({
          winner: 'plugin-fmt-a:winner',
          apiKeyId: restrictedKey.id,
          userId: restrictedKey.userId,
          firstId: 'claude-sonnet-4',
          lastId: 'gpt-5.5',
          ids: ['claude-sonnet-4', 'gpt-5.5'],
        });

        // Also matches by URL query parameter.
        const queryResp = await requestAppWithWarmModels('/v1/models?format=acme', {
          headers: { 'x-api-key': restrictedKey.key },
        });
        expect(queryResp.status).toBe(200);
        expect((await queryResp.json() as { winner: string }).winner).toBe('plugin-fmt-a:winner');

        // Unmatched caller falls through to built-in OpenAI format (still filtered).
        const fallbackResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key },
        });
        expect(fallbackResp.status).toBe(200);
        expect(fallbackResp.headers.get('x-formatted-by')).toBeNull();
        const fallbackBody = await fallbackResp.json() as { object: string; data: Array<{ id: string }> };
        expect(fallbackBody.object).toBe('list');
        expect(fallbackBody.data.map(model => model.id)).toEqual(['claude-sonnet-4', 'gpt-5.5']);
      },
    );
  });

  test('propagates plugin filter and formatter failures through the route error boundary', async () => {
    const { adminKey } = await seedMultiFormatCatalog();

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        modelsCatalogRegistry.setPluginOverlay('plugin-bad-filter', {
          filters: [{
            id: 'plugin-bad-filter:boom',
            order: 0,
            filter: () => {
              throw new Error('filter exploded');
            },
          }],
          formatters: [],
        });

        const openAiErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(openAiErr.status).toBe(502);
        expect(await openAiErr.json()).toEqual({
          error: { message: 'filter exploded', type: 'api_error' },
        });

        const geminiErr = await requestAppWithWarmModels('/v1beta/models', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(geminiErr.status).toBe(502);
        expect(await geminiErr.json()).toMatchObject({
          error: { code: 502, message: 'filter exploded', status: 'UNAVAILABLE' },
        });

        const geminiSingleErr = await requestAppWithWarmModels('/v1beta/models/gpt-5.5', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(geminiSingleErr.status).toBe(502);
        expect(await geminiSingleErr.json()).toMatchObject({
          error: { code: 502, message: 'filter exploded', status: 'UNAVAILABLE' },
        });

        modelsCatalogRegistry.setPluginOverlay('plugin-bad-filter', {
          filters: [{
            id: 'plugin-bad-filter:non-array',
            order: 0,
            filter: (() => null) as unknown as () => never,
          }],
          formatters: [],
        });
        const nonArrayErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(nonArrayErr.status).toBe(502);
        expect((await nonArrayErr.json() as { error: { message: string } }).error.message).toContain(
          'plugin-bad-filter:non-array',
        );

        modelsCatalogRegistry.clearPluginOverlay('plugin-bad-filter');
        modelsCatalogRegistry.setPluginOverlay('plugin-bad-fmt', {
          filters: [],
          formatters: [{
            id: 'plugin-bad-fmt:boom',
            order: 0,
            formatter: {
              match: () => true,
              format: () => {
                throw new Error('formatter exploded');
              },
            },
          }],
        });
        const fmtErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(fmtErr.status).toBe(502);
        expect(await fmtErr.json()).toEqual({
          error: { message: 'formatter exploded', type: 'api_error' },
        });
      },
    );
  });
});
