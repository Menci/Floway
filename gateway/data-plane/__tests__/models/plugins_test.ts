import { afterEach, describe, expect, test } from 'vitest';

import type {
  ModelsCatalogEntry,
  ModelsCatalogRequestContext,
} from '../../src/models/contracts.ts';
import { modelsCatalogRegistry } from '../../src/models/registry.ts';
import {
  buildMockUpstreamRecord,
  requestAppWithWarmModels,
  setupAppTest,
} from '../test-utils/app.ts';
import { resetModelsCatalogRegistryForTesting } from '../testing.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type {
  PluginFileStore,
  PluginKvStore,
  PluginServerContext,
} from '@floway-dev/plugin-contracts';
import { withMockedFetch } from '@floway-dev/test-utils';

afterEach(() => {
  resetModelsCatalogRegistryForTesting();
});

const makePluginStorage = (pluginId: string): Pick<PluginServerContext, 'kv' | 'files'> => ({
  kv: { owner: `kv:${pluginId}` } as unknown as PluginKvStore,
  files: { owner: `files:${pluginId}` } as unknown as PluginFileStore,
});

const seedMultiFormatCatalog = async () => {
  const { repo, apiKey: adminKey } = await setupAppTest({ upstream: null });
  await repo.modelAliases.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_catalog',
    name: 'Catalog Provider',
    hue: 210,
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

describe('/v1/models plugin transforms and formatters', () => {
  test('applies transforms in (order, id) sequence uniformly across OpenAI, Gemini, and Codex with per-plugin context and request signal', async () => {
    const { adminKey, restrictedKey } = await seedMultiFormatCatalog();
    const callOrder: string[] = [];
    const observedContexts: Array<{
      readonly id: string;
      readonly pluginId: string;
      readonly kv: PluginKvStore;
      readonly files: PluginFileStore;
      readonly signal: AbortSignal;
    }> = [];
    const storageA = makePluginStorage('plugin-a');
    const storageB = makePluginStorage('plugin-b');

    modelsCatalogRegistry.setPluginOverlay('plugin-b', {
      ...storageB,
      transforms: [{
        id: 'plugin-b:reverse-when-requested',
        order: 10,
        transform: (entries, ctx) => {
          callOrder.push('plugin-b:reverse-when-requested');
          observedContexts.push({
            id: 'plugin-b:reverse-when-requested',
            pluginId: ctx.pluginId,
            kv: ctx.kv,
            files: ctx.files,
            signal: ctx.signal,
          });
          return ctx.url.searchParams.get('reverse') === '1' ? [...entries].reverse() : entries;
        },
      }],
      formatters: [],
    });
    modelsCatalogRegistry.setPluginOverlay('plugin-a', {
      ...storageA,
      transforms: [{
        id: 'plugin-a:hide-for-restricted-key',
        order: -5,
        transform: async (entries, ctx) => {
          callOrder.push('plugin-a:hide-for-restricted-key');
          observedContexts.push({
            id: 'plugin-a:hide-for-restricted-key',
            pluginId: ctx.pluginId,
            kv: ctx.kv,
            files: ctx.files,
            signal: ctx.signal,
          });
          if (ctx.apiKey.id === restrictedKey.id) {
            return entries.filter(entry => entry.model.id !== 'hidden-secret-model');
          }
          return entries;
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
        const openAiController = new AbortController();
        const restrictedOpenAi = await requestAppWithWarmModels('/v1/models?reverse=1', {
          headers: { 'x-api-key': restrictedKey.key },
          signal: openAiController.signal,
        });
        expect(restrictedOpenAi.status).toBe(200);
        const restrictedOpenAiBody = await restrictedOpenAi.json() as {
          first_id: string | null;
          last_id: string | null;
          data: Array<{ id: string }>;
        };
        expect(callOrder).toEqual(['plugin-a:hide-for-restricted-key', 'plugin-b:reverse-when-requested']);
        expect(observedContexts).toHaveLength(2);
        expect(observedContexts[0]).toMatchObject({
          id: 'plugin-a:hide-for-restricted-key',
          pluginId: 'plugin-a',
          kv: storageA.kv,
          files: storageA.files,
        });
        expect(observedContexts[1]).toMatchObject({
          id: 'plugin-b:reverse-when-requested',
          pluginId: 'plugin-b',
          kv: storageB.kv,
          files: storageB.files,
        });
        expect(observedContexts[0]!.signal.aborted).toBe(false);
        openAiController.abort();
        expect(observedContexts[0]!.signal.aborted).toBe(true);
        expect(observedContexts[1]!.signal.aborted).toBe(true);
        expect(restrictedOpenAiBody.data.map(m => m.id)).toEqual(['gpt-5.5', 'claude-sonnet-4']);
        expect(restrictedOpenAiBody.first_id).toBe('gpt-5.5');
        expect(restrictedOpenAiBody.last_id).toBe('claude-sonnet-4');

        const adminOpenAi = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(adminOpenAi.status).toBe(200);
        const adminIds = ((await adminOpenAi.json()) as { data: Array<{ id: string }> }).data.map(m => m.id);
        expect(adminIds).toContain('hidden-secret-model');

        const geminiHeaders = {
          'x-api-key': restrictedKey.key,
          'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross',
        };
        const geminiList = await requestAppWithWarmModels('/v1beta/models', {
          headers: geminiHeaders,
        });
        expect(geminiList.status).toBe(200);
        const geminiListBody = await geminiList.json() as { models: Array<{ baseModelId: string }> };
        expect(geminiListBody.models.map(m => m.baseModelId)).toEqual(['claude-sonnet-4', 'gpt-5.5']);

        observedContexts.length = 0;
        const geminiSingleController = new AbortController();
        const geminiHidden = await requestAppWithWarmModels('/v1beta/models/hidden-secret-model', {
          headers: geminiHeaders,
          signal: geminiSingleController.signal,
        });
        expect(geminiHidden.status).toBe(404);
        expect(await geminiHidden.json()).toMatchObject({ error: { code: 404, status: 'NOT_FOUND' } });
        expect(observedContexts[0]!.signal.aborted).toBe(false);
        geminiSingleController.abort();
        expect(observedContexts[0]!.signal.aborted).toBe(true);

        const geminiHiddenAdmin = await requestAppWithWarmModels('/v1beta/models/hidden-secret-model', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0 gl-node/cross' },
        });
        expect(geminiHiddenAdmin.status).toBe(200);

        const codexResp = await requestAppWithWarmModels('/azure-api.codex/models?client_version=0.177.4', {
          headers: { 'x-api-key': restrictedKey.key, 'user-agent': 'codex_cli_rs/0.177.4 (Linux; x86_64)' },
        });
        expect(codexResp.status).toBe(200);
        const codexBody = await codexResp.json() as { models: Array<{ slug: string; display_name: string }> };
        expect(codexBody.models.map(m => m.slug)).toEqual(['claude-sonnet-4', 'gpt-5.5']);
        // Models seeded without display_name keep Codex's bundled display_name
        // fallback when no transform customized it.
        expect(codexBody.models.find(m => m.slug === 'gpt-5.5')?.display_name).toBe('GPT-5.5');
      },
    );
  });

  test('runs plugin formatters in (order, id) order ahead of built-in formatters with ModelsCatalogEntry[] (including contributions and formatter filtering) and falls through when unmatched', async () => {
    const { repo, restrictedKey } = await seedMultiFormatCatalog();
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_embeddings',
      name: 'Embeddings Provider',
      hue: 120,
      config: {
        baseUrl: 'https://embed.example.com',
        apiKey: 'sk-embed',
        endpoints: {},
        modelsFetch: { enabled: false },
      },
    }), {
      manualModels: [
        {
          upstreamModelId: 'text-embedding-3',
          display_name: 'Text Embedding 3',
          kind: 'embedding',
          endpoints: { openaiEmbeddings: {} },
        },
      ],
    });
    await repo.modelAliases.insert({
      id: 'alias_fast',
      name: 'fast-chat',
      kind: 'generation',
      selection: 'first-available',
      displayName: 'Fast Chat',
      visibleInModelsList: true,
      targets: [{ target_model_id: 'gpt-5.5', rules: {} }],
      announcedMetadata: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const storageFmtA = makePluginStorage('plugin-fmt-a');

    modelsCatalogRegistry.setPluginOverlay('plugin-transform', {
      ...makePluginStorage('plugin-transform'),
      transforms: [{
        id: 'plugin-transform:curate-and-synthesize',
        order: 0,
        transform: entries => [
          ...entries.filter(entry => entry.model.id !== 'hidden-secret-model'),
          {
            model: {
              id: 'synthetic-router',
              object: 'model',
              type: 'model',
              display_name: 'Synthetic Router',
              kind: 'generation',
              limits: { max_context_window_tokens: 64_000 },
              endpoints: { openaiChatCompletions: {} },
              opaqueBlobCompatibilityScope: { bindToUpstream: true },
            },
            contributions: [],
          },
        ],
      }],
      formatters: [],
    });
    modelsCatalogRegistry.setPluginOverlay('plugin-fmt-b', {
      ...makePluginStorage('plugin-fmt-b'),
      transforms: [],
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
      ...storageFmtA,
      transforms: [],
      formatters: [{
        id: 'plugin-fmt-a:winner',
        order: -1,
        formatter: {
          match: ctx => ctx.headers.get('x-custom-client') === 'acme',
          format: (entries, ctx) => {
            expect(ctx.pluginId).toBe('plugin-fmt-a');
            expect(ctx.kv).toBe(storageFmtA.kv);
            expect(ctx.files).toBe(storageFmtA.files);
            // Formatter filters out non-generation rows (just like built-in Gemini)
            // and inspects entry.contributions (just like built-in Codex).
            const generationEntries = entries.filter(entry => entry.model.kind === 'generation');
            return Response.json({
              winner: 'plugin-fmt-a:winner',
              apiKeyId: ctx.apiKey.id,
              userId: ctx.user.id,
              rows: generationEntries.map(entry => ({
                id: entry.model.id,
                contributions: entry.contributions.map(c => ({
                  upstreamId: c.upstream.id,
                  upstreamKind: c.upstream.kind,
                  upstreamName: c.upstream.name,
                  upstreamHue: c.upstream.hue,
                  upstreamModelId: c.model.upstreamModelId,
                })),
              })),
            }, {
              headers: { 'x-formatted-by': 'plugin-fmt-a' },
            });
          },
        },
      }],
    });

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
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
          rows: [
            {
              id: 'claude-sonnet-4',
              contributions: [{
                upstreamId: 'up_catalog',
                upstreamKind: 'custom',
                upstreamName: 'Catalog Provider',
                upstreamHue: 210,
                upstreamModelId: 'claude-sonnet-4',
              }],
            },
            {
              id: 'gpt-5.5',
              contributions: [{
                upstreamId: 'up_catalog',
                upstreamKind: 'custom',
                upstreamName: 'Catalog Provider',
                upstreamHue: 210,
                upstreamModelId: 'gpt-5.5',
              }],
            },
            {
              id: 'fast-chat',
              contributions: [{
                upstreamId: 'up_catalog',
                upstreamKind: 'custom',
                upstreamName: 'Catalog Provider',
                upstreamHue: 210,
                upstreamModelId: 'gpt-5.5',
              }],
            },
            {
              id: 'synthetic-router',
              contributions: [],
            },
          ],
        });

        // Unmatched plugin formatters fall through to the matching built-in formatter.
        const fallbackResp = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': restrictedKey.key },
        });
        expect(fallbackResp.status).toBe(200);
        expect(fallbackResp.headers.get('x-formatted-by')).toBeNull();
        const fallbackBody = await fallbackResp.json() as { object: string; data: Array<{ id: string }> };
        expect(fallbackBody.object).toBe('list');
        expect(fallbackBody.data.map(model => model.id)).toEqual([
          'claude-sonnet-4',
          'gpt-5.5',
          'text-embedding-3',
          'fast-chat',
          'synthetic-router',
        ]);
      },
    );
  });

  test('freezes ModelsCatalogEntry and contributions for plugin formatters even with zero transforms', async () => {
    const { adminKey } = await seedMultiFormatCatalog();
    modelsCatalogRegistry.setPluginOverlay('plugin-fmt-only', {
      ...makePluginStorage('plugin-fmt-only'),
      transforms: [],
      formatters: [{
        id: 'plugin-fmt-only:check-frozen',
        order: 0,
        formatter: {
          match: () => true,
          format: entries => Response.json({
            frozenEntries: Object.isFrozen(entries),
            frozenEntry: Object.isFrozen(entries[0]),
            frozenModel: Object.isFrozen(entries[0]?.model),
            frozenContributions: Object.isFrozen(entries[0]?.contributions),
            frozenContribution: Object.isFrozen(entries[0]?.contributions[0]),
            frozenUpstream: Object.isFrozen(entries[0]?.contributions[0]?.upstream),
            frozenUpstreamModel: Object.isFrozen(entries[0]?.contributions[0]?.model),
          }),
        },
      }],
    });

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        const res = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          frozenEntries: true,
          frozenEntry: true,
          frozenModel: true,
          frozenContributions: true,
          frozenContribution: true,
          frozenUpstream: true,
          frozenUpstreamModel: true,
        });
      },
    );
  });

  test('propagates plugin transform and formatter failures through the route error boundary', async () => {
    const { adminKey } = await seedMultiFormatCatalog();

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        modelsCatalogRegistry.setPluginOverlay('plugin-bad-transform', {
          ...makePluginStorage('plugin-bad-transform'),
          transforms: [{
            id: 'plugin-bad-transform:boom',
            order: 0,
            transform: () => {
              throw new Error('transform exploded');
            },
          }],
          formatters: [],
        });

        const openAiErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(openAiErr.status).toBe(502);
        expect(await openAiErr.json()).toEqual({
          error: { message: 'transform exploded', type: 'api_error' },
        });

        const geminiErr = await requestAppWithWarmModels('/v1beta/models', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(geminiErr.status).toBe(502);
        expect(await geminiErr.json()).toMatchObject({
          error: { code: 502, message: 'transform exploded', status: 'UNAVAILABLE' },
        });

        const geminiSingleErr = await requestAppWithWarmModels('/v1beta/models/gpt-5.5', {
          headers: { 'x-api-key': adminKey.key, 'user-agent': 'google-genai-sdk/1.0.0' },
        });
        expect(geminiSingleErr.status).toBe(502);
        expect(await geminiSingleErr.json()).toMatchObject({
          error: { code: 502, message: 'transform exploded', status: 'UNAVAILABLE' },
        });

        modelsCatalogRegistry.setPluginOverlay('plugin-bad-transform', {
          ...makePluginStorage('plugin-bad-transform'),
          transforms: [{
            id: 'plugin-bad-transform:non-array',
            order: 0,
            transform: (() => null) as unknown as () => never,
          }],
          formatters: [],
        });
        const nonArrayErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(nonArrayErr.status).toBe(502);
        expect((await nonArrayErr.json() as { error: { message: string } }).error.message).toContain(
          'plugin-bad-transform:non-array',
        );

        modelsCatalogRegistry.setPluginOverlay('plugin-bad-transform', {
          ...makePluginStorage('plugin-bad-transform'),
          transforms: [{
            id: 'plugin-bad-transform:invalid-entry',
            order: 0,
            transform: (entries => entries.map(entry => entry.model) as unknown as readonly ModelsCatalogEntry[]),
          }],
          formatters: [],
        });
        const invalidEntryErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(invalidEntryErr.status).toBe(502);
        expect((await invalidEntryErr.json() as { error: { message: string } }).error.message).toContain(
          'plugin-bad-transform:invalid-entry',
        );

        modelsCatalogRegistry.clearPluginOverlay('plugin-bad-transform');
        modelsCatalogRegistry.setPluginOverlay('plugin-bad-fmt', {
          ...makePluginStorage('plugin-bad-fmt'),
          transforms: [],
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

        modelsCatalogRegistry.setPluginOverlay('plugin-bad-fmt', {
          ...makePluginStorage('plugin-bad-fmt'),
          transforms: [],
          formatters: [{
            id: 'plugin-bad-fmt:async-match',
            order: 0,
            formatter: {
              match: (async () => false) as unknown as () => boolean,
              format: () => Response.json({ hijacked: true }),
            },
          }],
        });
        const asyncMatchErr = await requestAppWithWarmModels('/v1/models', {
          headers: { 'x-api-key': adminKey.key },
        });
        expect(asyncMatchErr.status).toBe(502);
        expect(await asyncMatchErr.json()).toEqual({
          error: {
            type: 'api_error',
            message: expect.stringContaining('plugin-bad-fmt:async-match'),
          },
        });
      },
    );
  });

  test('scrubs credentials, freezes user/apiKey DTOs, and isolates Headers/URL clones across plugin invocations', async () => {
    const { repo } = await setupAppTest({ upstream: null });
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
          display_name: 'GPT-5.5',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
        },
      ],
    });

    const scopedUser = {
      id: 42,
      username: 'alice',
      email: 'alice@example.com',
      passwordHash: 'scrypt$super-secret-hash',
      isAdmin: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    };
    await repo.users.save(scopedUser);
    await repo.accessRecords.save({
      principal: { kind: 'user', id: scopedUser.id },
      scope: { kind: 'upstream', upstreamId: 'up_catalog' },
      sortOrder: 0,
      values: { 'Model.Use': true },
    });
    const scopedKey = {
      id: 'key_scoped',
      userId: scopedUser.id,
      name: 'Scoped Key',
      key: 'sk-floway-scoped-secret',
      serverSecret: '22'.repeat(32),
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: ['up_catalog'],
      deletedAt: null,
      dumpRetentionSeconds: null,
      enabled: true,
    };
    await repo.apiKeys.save(scopedKey);

    const observed: Array<{
      readonly stage: string;
      readonly safeHeader: string | null;
      readonly poisonHeader: string | null;
      readonly keepParam: string | null;
      readonly keyParam: string | null;
      readonly poisonParam: string | null;
    }> = [];
    const isolationStorage = makePluginStorage('plugin-isolation');

    const recordAndMutate = (stage: string, ctx: ModelsCatalogRequestContext) => {
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(Object.isFrozen(ctx.user)).toBe(true);
      expect(Object.isFrozen(ctx.apiKey)).toBe(true);
      expect(Object.isFrozen(ctx.apiKey.upstreamIds)).toBe(true);
      expect(ctx.pluginId).toBe('plugin-isolation');
      expect(ctx.kv).toBe(isolationStorage.kv);
      expect(ctx.files).toBe(isolationStorage.files);
      expect(ctx.signal).toBeInstanceOf(AbortSignal);

      expect(ctx.user).toEqual({
        id: scopedUser.id,
        username: 'alice',
        email: 'alice@example.com',
        isAdmin: false,
      });
      expect('passwordHash' in ctx.user).toBe(false);
      expect(ctx.apiKey).toEqual({
        id: 'key_scoped',
        name: 'Scoped Key',
        upstreamIds: ['up_catalog'],
      });
      expect('key' in ctx.apiKey).toBe(false);
      expect('serverSecret' in ctx.apiKey).toBe(false);

      for (const forbiddenHeader of [
        'authorization',
        'proxy-authorization',
        'cookie',
        'api-key',
        'x-api-key',
        'x-goog-api-key',
      ]) {
        expect(ctx.headers.get(forbiddenHeader), `${stage}:${forbiddenHeader}`).toBeNull();
      }

      observed.push({
        stage,
        safeHeader: ctx.headers.get('x-safe-header'),
        poisonHeader: ctx.headers.get('x-poison'),
        keepParam: ctx.url.searchParams.get('keep'),
        keyParam: ctx.url.searchParams.get('key'),
        poisonParam: ctx.url.searchParams.get('poison'),
      });

      ctx.headers.set('x-poison', `from-${stage}`);
      ctx.headers.delete('x-safe-header');
      ctx.url.searchParams.set('poison', `from-${stage}`);
      ctx.url.searchParams.delete('keep');
    };

    modelsCatalogRegistry.setPluginOverlay('plugin-isolation', {
      ...isolationStorage,
      transforms: [
        {
          id: 'plugin-isolation:transform-1',
          order: 1,
          transform: (entries, ctx) => {
            recordAndMutate('transform-1', ctx);
            return entries;
          },
        },
        {
          id: 'plugin-isolation:transform-2',
          order: 2,
          transform: (entries, ctx) => {
            recordAndMutate('transform-2', ctx);
            return entries;
          },
        },
      ],
      formatters: [
        {
          id: 'plugin-isolation:fmt-1',
          order: 1,
          formatter: {
            match: ctx => {
              recordAndMutate('match-1', ctx);
              return false;
            },
            format: () => Response.json({ wrong: true }),
          },
        },
        {
          id: 'plugin-isolation:fmt-2',
          order: 2,
          formatter: {
            match: ctx => {
              recordAndMutate('match-2', ctx);
              return true;
            },
            format: (entries, ctx) => {
              recordAndMutate('format-2', ctx);
              return Response.json({ count: entries.length });
            },
          },
        },
      ],
    });

    await withMockedFetch(
      () => { throw new Error('manual models require no fetch'); },
      async () => {
        const res = await requestAppWithWarmModels(`/v1/models?key=${scopedKey.key}&keep=visible`, {
          headers: {
            authorization: `Bearer ${scopedKey.key}`,
            'proxy-authorization': 'Basic secret',
            cookie: 'sid=top-secret',
            'api-key': scopedKey.key,
            'x-api-key': scopedKey.key,
            'x-goog-api-key': scopedKey.key,
            'x-safe-header': 'clean-value',
          },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ count: 1 });
        expect(observed).toEqual([
          { stage: 'match-1', safeHeader: 'clean-value', poisonHeader: null, keepParam: 'visible', keyParam: null, poisonParam: null },
          { stage: 'match-2', safeHeader: 'clean-value', poisonHeader: null, keepParam: 'visible', keyParam: null, poisonParam: null },
          { stage: 'transform-1', safeHeader: 'clean-value', poisonHeader: null, keepParam: 'visible', keyParam: null, poisonParam: null },
          { stage: 'transform-2', safeHeader: 'clean-value', poisonHeader: null, keepParam: 'visible', keyParam: null, poisonParam: null },
          { stage: 'format-2', safeHeader: 'clean-value', poisonHeader: null, keepParam: 'visible', keyParam: null, poisonParam: null },
        ]);
      },
    );
  });
});
