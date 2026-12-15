import { describe, expect, it } from 'vitest';

import bundled from '../../src/codex/catalog/bundled.json' with { type: 'json' };
import { app as codexApp, buildMockUpstreamRecord, requestApp, setupAppTest, warmModelsForTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamModel } from '@floway-dev/upstream';
import {
  createMockUpstreamRegistration,
  stubUpstreamModel,
  withMockUpstreamRegistrations,
} from '@floway-dev/upstream/testing';

const CODEX_USER_AGENT = 'codex_cli_rs/0.169.0';

interface CodexModelsResponse {
  models: Array<{
    slug: string;
    auto_review_model_override: string | null;
    display_name?: string;
    context_window?: number;
    max_context_window?: number;
    auto_compact_token_limit?: number | null;
    input_modalities?: string[];
    supports_image_detail_original?: boolean;
    supported_reasoning_levels?: Array<{ effort: string }>;
    default_reasoning_level?: string;
    service_tiers?: Array<{ id: string; name: string; description: string }>;
  }>;
}

const requestCodexModels = async (apiKey: string): Promise<Response> => {
  await warmModelsForTest();
  return await codexApp.request('/azure-api.codex/models', {
    headers: { authorization: `Bearer ${apiKey}`, 'user-agent': CODEX_USER_AGENT },
  });
};

describe('Codex model-provider routes', () => {
  it('uses bundled Astra metadata when the 0.177.0 client catalog predates the model', async () => {
    const { apiKey, repo } = await setupAppTest({ upstream: buildMockUpstreamRecord({ id: 'up_astra' }) });
    await repo.modelAliases.deleteAll();
    const id = 'gpt-6.3-astra';
    const supported = ['low', 'medium', 'high', 'xhigh', 'max'];
    const registration = createMockUpstreamRegistration({
      kind: 'custom',
      catalogMode: 'remote',
      getModels: async () => [stubUpstreamModel({
        id, upstreamModelId: id, endpoints: { openaiResponses: {} },
        chat: { reasoning: { effort: { supported, default: 'medium' } } },
        unlistedReasoningEfforts: ['disabled'],
      })],
    });
    const fetched: string[] = [];
    await withMockUpstreamRegistrations([registration], async () => await withMockedFetch(request => {
      fetched.push(request.url);
      if (!request.url.includes('/rust-v0.177.0/')) return new Response(null, { status: 404 });
      return jsonResponse({ models: bundled.models.filter(model => model.slug !== id) });
    }, async () => {
      await warmModelsForTest();
      const authorization = `Bearer ${apiKey.key}`;
      const plain = await requestApp('/v1/models', { headers: { authorization } });
      expect(plain.status).toBe(200);
      const catalog = await plain.json() as { data: { id: string }[] };
      expect(catalog).toMatchObject({ data: [{ id, chat: { reasoning: { effort: { supported, default: 'medium' } } } }] });
      expect(catalog.data[0]).not.toHaveProperty('unlistedReasoningEfforts');
      const response = await requestApp('/v1/models?client_version=0.177.0', {
        headers: { authorization, 'user-agent': 'codex_cli_rs/0.177.0' },
      });
      expect(response.status).toBe(200);
      expect(fetched).toEqual([expect.stringContaining('/rust-v0.177.0/')]);
      const [astra] = (await response.json() as CodexModelsResponse).models;
      expect(astra.slug).toBe(id);
      expect(astra.supported_reasoning_levels?.map(level => level.effort)).toEqual([...supported, 'ultra', 'persistent']);
      const source = bundled.models.find(model => model.slug === id)!;
      expect(source.model_messages.persistent_instructions).toBeTruthy();
      expect(source.model_messages.persistent_turn_budget).toBeDefined();
      expect(astra).toMatchObject({ multi_agent_reasoning_effort: 'xhigh', model_messages: source.model_messages });
      const old = await requestApp('/v1/models', { headers: { authorization, 'user-agent': 'codex_cli_rs/0.144.1' } });
      expect(old.status).toBe(200);
      const [legacy] = (await old.json() as CodexModelsResponse).models;
      expect(legacy.slug).toBe(id);
      expect(legacy).not.toHaveProperty('model_messages.persistent_turn_budget');
      expect(legacy.supported_reasoning_levels?.map(level => level.effort)).toEqual(supported);
      for (const agent of ['pi/1.0', 'omp/1.0']) {
        const output = await requestApp('/v1/models', { headers: { authorization, 'user-agent': agent } });
        expect(output.status).toBe(200);
        const data = await output.json() as { models: { id: string; thinkingLevelMap?: Record<string, string | null>; thinking?: { efforts: string[] } }[] };
        const [model] = data.models;
        expect(model.id).toBe(id);
        expect(model.thinking?.efforts ?? Object.values(model.thinkingLevelMap!).filter(Boolean)).toEqual(supported);
      }
    }));
  });

  it('requires every reachable alias target to accept the persistent wire request without an effort override', async () => {
    const { apiKey, repo } = await setupAppTest({ upstream: buildMockUpstreamRecord({ id: 'up_alias' }) });
    await repo.modelAliases.deleteAll();
    const id = 'gpt-6.3-astra';
    const registration = createMockUpstreamRegistration({
      kind: 'custom',
      catalogMode: 'remote',
      getModels: async () => [id, 'other'].map(slug => stubUpstreamModel({
        id: slug, upstreamModelId: slug, endpoints: { openaiResponses: {} },
        chat: { reasoning: { effort: { supported: ['high'], default: 'high' } } },
        ...(slug === id ? { unlistedReasoningEfforts: ['disabled'] } : {}),
      })),
    });
    const native = { target_model_id: id, rules: {} };
    const other = { target_model_id: 'other', rules: {} };
    for (const [name, targets] of Object.entries({
      native: [native],
      mixed: [native, other],
      pinned: [{ ...native, rules: { reasoning: { effort: 'high' } } }],
      [`other/${id}`]: [other],
    })) {
      await repo.modelAliases.insert({
        id: `alias_${name}`, name, kind: 'chat', selection: 'first-available', targets,
        displayName: null, visibleInModelsList: true, announcedMetadata: null,
        sortOrder: 0, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
      });
    }
    await withMockUpstreamRegistrations([registration], async () => await withMockedFetch(() => jsonResponse(bundled), async () => {
      await warmModelsForTest();
      const response = await requestApp('/v1/models', {
        headers: { authorization: `Bearer ${apiKey.key}`, 'user-agent': 'codex_cli_rs/0.177.3' },
      });
      expect(response.status).toBe(200);
      const { models } = await response.json() as CodexModelsResponse;
      expect(models.map(model => model.slug).sort()).toEqual([id, 'other', 'native', 'mixed', 'pinned', `other/${id}`].sort());
      expect(models.filter(model => model.supported_reasoning_levels?.some(level => level.effort === 'persistent'))
        .map(model => model.slug).sort()).toEqual([id, 'native']);
    }));
  });

  it('synthesizes Codex catalog entries from standard model metadata across both model routes', async () => {
    const { apiKey, repo } = await setupAppTest({
      upstream: buildMockUpstreamRecord({ id: 'up_codex' }),
    });
    await repo.modelAliases.deleteAll();
    await repo.modelAliases.insert({
      id: 'alias_codex-auto-review', name: 'codex-auto-review', kind: 'chat', selection: 'first-available',
      displayName: 'Codex Auto Review', visibleInModelsList: true,
      targets: [{ target_model_id: 'gpt-6.1-sol', rules: {} }],
      announcedMetadata: {
        limits: { max_context_window_tokens: 256000, max_prompt_tokens: 200000, max_output_tokens: 56000 },
        chat: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' } } },
      },
      sortOrder: 0, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    });
    await repo.modelAliases.insert({
      id: 'alias_gpt-5.6-luna', name: 'gpt-5.6-luna', kind: 'chat', selection: 'first-available',
      displayName: 'Review gpt-5.6-luna', visibleInModelsList: true,
      targets: [{ target_model_id: 'gpt-6.1-sol', rules: {} }],
      announcedMetadata: {
        limits: { max_context_window_tokens: 262144, max_prompt_tokens: 200000, max_output_tokens: 60000 },
        chat: { modalities: { input: ['text', 'image'], output: ['text'] }, image_detail_original: false },
      },
      sortOrder: 1, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    });
    await repo.modelAliases.insert({
      id: 'alias_hidden-codex', name: 'hidden-codex', kind: 'chat', selection: 'first-available',
      displayName: null, visibleInModelsList: false, targets: [{ target_model_id: 'gpt-6.1-sol', rules: {} }],
      announcedMetadata: null, sortOrder: 2, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    });

    interface MockCatalogItem {
      id: string;
      display_name: string;
      limits?: UpstreamModel['limits'];
      chat?: UpstreamModel['chat'];
      pricing?: UpstreamModel['pricing'];
    }

    const registration = createMockUpstreamRegistration({
      kind: 'custom',
      catalogMode: 'remote',
      getModels: async (_record, { fetcher }) => {
        const res = await fetcher('https://mock-upstream.example.com/models', { method: 'GET' });
        const payload = await res.json() as { data: MockCatalogItem[] };
        return payload.data.map(item => stubUpstreamModel({
          id: item.id,
          upstreamModelId: item.id,
          display_name: item.display_name,
          endpoints: { openaiResponses: {} },
          limits: item.limits ?? {},
          ...(item.chat !== undefined ? { chat: item.chat } : {}),
          ...(item.pricing !== undefined ? { pricing: item.pricing } : {}),
        }));
      },
    });

    const body = await withMockUpstreamRegistrations([registration], async () => await withMockedFetch(
      (request: Request): Response => {
        const url = new URL(request.url);
        if (url.hostname === 'raw.githubusercontent.com') return new Response(null, { status: 404 });
        if (url.pathname === '/models') {
          const data: MockCatalogItem[] = [
            {
              id: 'audio-model',
              display_name: 'Audio',
              limits: { max_context_window_tokens: 64000 },
              chat: { modalities: { input: ['text', 'audio'], output: ['text'] }, image_detail_original: false },
              pricing: {
                entries: [
                  { selector: { serviceTier: 'ultrafast' }, rates: { input_tokens: '2' } },
                ],
              },
            },
            {
              id: 'video-only',
              display_name: 'Video',
              chat: { modalities: { input: [], output: ['text'] }, image_detail_original: false },
            },
            {
              id: 'gpt-6.1-sol',
              display_name: 'GPT-6.1 Sol',
              limits: { max_context_window_tokens: 872000 },
              chat: { image_detail_original: false },
            },
            {
              id: 'unlimited-model',
              display_name: 'Unlimited Model',
              chat: { image_detail_original: false },
            },
          ];
          return jsonResponse({ object: 'list', data });
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const namespaced = await requestCodexModels(apiKey.key);
        const sharedCatalog = await requestApp('/models', {
          headers: { authorization: `Bearer ${apiKey.key}`, 'user-agent': CODEX_USER_AGENT },
        });
        expect(namespaced.status).toBe(200);
        expect(sharedCatalog.status).toBe(200);
        const catalog = await namespaced.json() as CodexModelsResponse;
        expect(await sharedCatalog.json()).toEqual(catalog);
        const old = await requestApp('/models', { headers: { authorization: `Bearer ${apiKey.key}`, 'user-agent': 'codex_cli_rs/0.144.0' } });
        expect((await old.json() as CodexModelsResponse).models.find(m => m.slug === 'audio-model')).toMatchObject({ input_modalities: ['text'] });
        expect(catalog.models.length).toBeGreaterThan(0);
        expect(catalog.models.every(model => model.auto_review_model_override === null)).toBe(true);
        for (const [rules, expected] of [[['codex-auto-review'], 'codex-auto-review'], [[], null], [['hidden-codex'], null], [['gpt-.*-luna', 'codex-auto-review'], 'gpt-5.6-luna']] as const) {
          await repo.clientSettings.save('global', 'global', { codexAutoApprovalModels: rules });
          const response = await requestCodexModels(apiKey.key);
          expect(response.status).toBe(200);
          const next = await response.json() as CodexModelsResponse;
          expect(next.models.map(model => model.slug)).toEqual(catalog.models.map(model => model.slug));
          expect(next.models.every(model => model.auto_review_model_override === expected)).toBe(true);
        }
        // User override takes precedence over global; key override takes precedence over user.
        await repo.clientSettings.save('user', String(apiKey.userId), { codexAutoApprovalModels: [] });
        const userCleared = await (await requestCodexModels(apiKey.key)).json() as CodexModelsResponse;
        expect(userCleared.models.every(model => model.auto_review_model_override === null)).toBe(true);

        await repo.clientSettings.save('key', apiKey.id, { codexAutoApprovalModels: ['codex-auto-review'] });
        const keyPinned = await (await requestCodexModels(apiKey.key)).json() as CodexModelsResponse;
        expect(keyPinned.models.every(model => model.auto_review_model_override === 'codex-auto-review')).toBe(true);
        return catalog;
      },
    ));
    const bySlug = Object.fromEntries(body.models.map(model => [model.slug, model]));
    expect(bySlug['audio-model']).toMatchObject({
      context_window: 64000,
      max_context_window: 64000,
      input_modalities: ['text', 'audio'],
      service_tiers: [{ id: 'ultrafast', name: 'ultrafast', description: '' }],
    });
    expect(bySlug).not.toHaveProperty('video-only');
    expect(bySlug['gpt-6.1-sol']).toMatchObject({ context_window: 872000, max_context_window: 872000, auto_compact_token_limit: null });
    expect(bySlug['unlimited-model']).toMatchObject({ context_window: 128000, max_context_window: 128000 });
    expect(bySlug['codex-auto-review']).toMatchObject({
      display_name: 'Codex Auto Review', context_window: 200000, max_context_window: 200000,
      input_modalities: ['text', 'image'], default_reasoning_level: 'medium',
    });
    expect(bySlug['codex-auto-review'].supported_reasoning_levels?.map(level => level.effort)).toEqual(['low', 'medium', 'high']);
    expect(bySlug['gpt-5.6-luna']).toMatchObject({
      display_name: 'Review gpt-5.6-luna', context_window: 200000, max_context_window: 200000,
      input_modalities: ['text', 'image'], supports_image_detail_original: false,
    });
    expect(bySlug).not.toHaveProperty('hidden-codex');
  });

  it('only uses an auto-approval model reachable by the requesting API key', async () => {
    const { apiKey, repo } = await setupAppTest({ upstream: null });
    for (const [upstreamId, modelId] of [['up_parent', 'parent-model'], ['up_approval', 'approval-model']] as const) {
      await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
        id: upstreamId,
        name: upstreamId,
        config: {
          baseUrl: 'https://upstream.example',
          apiKey: 'upstream-key',
          endpoints: {},
          modelsFetch: { enabled: false },
        },
      }), {
        manualModels: [{ upstreamModelId: modelId, kind: 'chat', endpoints: { openaiResponses: {} } }],
      });
    }
    await repo.modelAliases.insert({
      id: 'alias_codex-auto-review', name: 'codex-auto-review', kind: 'chat', selection: 'first-available',
      displayName: null, visibleInModelsList: true,
      targets: [{ target_model_id: 'approval-model', rules: {} }],
      announcedMetadata: null, sortOrder: 0,
      createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z',
    });
    const restrictedKey = { ...apiKey, id: 'key_restricted', key: 'restricted-key', upstreamIds: ['up_parent'] };
    await repo.apiKeys.save(restrictedKey);

    await withMockedFetch(request => {
      if (new URL(request.url).hostname === 'raw.githubusercontent.com') return new Response(null, { status: 404 });
      throw new Error(`Unhandled fetch ${request.url}`);
    }, async () => {
      const unrestricted = await requestCodexModels(apiKey.key);
      expect(unrestricted.status).toBe(200);
      const unrestrictedCatalog = await unrestricted.json() as CodexModelsResponse;
      expect(unrestrictedCatalog.models).toContainEqual(expect.objectContaining({ slug: 'codex-auto-review' }));
      expect(unrestrictedCatalog.models).toContainEqual(expect.objectContaining({
        slug: 'parent-model', auto_review_model_override: null,
      }));

      await repo.clientSettings.save('global', 'global', { codexAutoApprovalModels: ['codex-auto-review'] });
      const unrestrictedCustom = await (await requestCodexModels(apiKey.key)).json() as CodexModelsResponse;
      expect(unrestrictedCustom.models).toContainEqual(expect.objectContaining({
        slug: 'parent-model', auto_review_model_override: 'codex-auto-review',
      }));

      const restricted = await requestCodexModels(restrictedKey.key);
      expect(restricted.status).toBe(200);
      const restrictedCatalog = await restricted.json() as CodexModelsResponse;
      expect(restrictedCatalog.models).toMatchObject([{ slug: 'parent-model', auto_review_model_override: null }]);

      await repo.clientSettings.save('global', 'global', { codexAutoApprovalModels: ['approval-.+', 'parent-.+'] });
      const scoped = await (await requestCodexModels(restrictedKey.key)).json() as CodexModelsResponse;
      expect(scoped.models).toMatchObject([{ slug: 'parent-model', auto_review_model_override: 'parent-model' }]);
      const all = await (await requestCodexModels(apiKey.key)).json() as CodexModelsResponse;
      expect(all.models.map(model => model.slug)).toEqual(unrestrictedCatalog.models.map(model => model.slug));
      expect(new Set(all.models.map(model => model.auto_review_model_override))).toEqual(new Set(['approval-model']));
    });
  });

  it('owns the namespaced alpha-search path', async () => {
    const { apiKey } = await setupAppTest();
    const response = await codexApp.request('/azure-api.codex/alpha/search', {
      method: 'POST',
      body: JSON.stringify({ commands: {} }),
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ output: expect.any(String) });
  });
});
