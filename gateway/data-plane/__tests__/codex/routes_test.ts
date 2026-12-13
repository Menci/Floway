import { describe, expect, it } from 'vitest';

import { app as codexApp, buildMockUpstreamRecord, requestApp, setupAppTest, warmModelsForTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { CodexModelMetadata, UpstreamModel } from '@floway-dev/upstream';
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
    base_instructions?: string;
    model_messages?: { instructions_template?: string | null } | null;
  }>;
}

const requestCodexModels = async (apiKey: string): Promise<Response> => {
  await warmModelsForTest();
  return await codexApp.request('/azure-api.codex/models', {
    headers: { authorization: `Bearer ${apiKey}`, 'user-agent': CODEX_USER_AGENT },
  });
};

describe('Codex model-provider routes', () => {
  it('preserves backend defaults and override ceilings through catalog refresh and both model routes', async () => {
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

    interface MockCodexCatalogItem {
      id: string;
      display_name: string;
      limits?: UpstreamModel['limits'];
      chat?: UpstreamModel['chat'];
      codexMetadata: CodexModelMetadata;
    }

    const codexRegistration = createMockUpstreamRegistration({
      kind: 'custom',
      catalogMode: 'remote',
      getModels: async (_record, { fetcher }) => {
        const res = await fetcher('https://mock-upstream.example.com/models', { method: 'GET' });
        const payload = await res.json() as { data: MockCodexCatalogItem[] };
        return payload.data.map(item => stubUpstreamModel({
          id: item.id,
          upstreamModelId: item.id,
          display_name: item.display_name,
          endpoints: { openaiResponses: {} },
          limits: item.limits ?? {},
          ...(item.chat !== undefined ? { chat: item.chat } : {}),
          upstreamData: item.codexMetadata,
        }));
      },
      codexModelMetadata: model => model.upstreamData as CodexModelMetadata,
    });

    const body = await withMockUpstreamRegistrations([codexRegistration], async () => await withMockedFetch(
      (request: Request): Response => {
        const url = new URL(request.url);
        if (url.hostname === 'raw.githubusercontent.com') return new Response(null, { status: 404 });
        if (url.pathname === '/models') {
          const data: MockCodexCatalogItem[] = [
            ...([['gpt-6.2-sol', 500000], ['gpt-6.2-astra', 272000]] as const).map(([id, context_window]): MockCodexCatalogItem => ({
              id,
              display_name: id,
              limits: { max_context_window_tokens: 872000 },
              chat: {
                modalities: { input: ['text', 'image'], output: ['text'] },
                image_detail_original: false,
                reasoning: { effort: { supported: ['xhigh', 'max', 'ultra'], default: 'xhigh' } },
              },
              codexMetadata: {
                context_window,
                max_context_window: 872000,
                service_tiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }],
                tool_mode: 'code_mode_only',
                apply_patch_tool_type: 'freeform',
                multi_agent_version: 'v2',
                multi_agent_reasoning_effort: 'xhigh',
                support_verbosity: true,
                default_verbosity: 'low',
                supports_reasoning_summary_parameter: true,
                supports_reasoning_summaries: true,
                supports_search_tool: true,
                supports_reasoning_effort_updates: true,
                experimental_supported_tools: ['clock', 'multi_agent_v2_in_code_mode'],
              },
            })),
            {
              id: 'audio-model',
              display_name: 'Audio',
              chat: { modalities: { input: ['text', 'audio'], output: ['text'] }, image_detail_original: false },
              codexMetadata: {
                context_window: 64000,
                service_tiers: [{ id: 'ultrafast', name: 'Ultrafast', description: 'Account tier' }],
              },
            },
            {
              id: 'video-only',
              display_name: 'Video',
              chat: { modalities: { input: [], output: ['text'] }, image_detail_original: false },
              codexMetadata: { context_window: 64000 },
            },
            {
              id: 'gpt-6.1-sol',
              display_name: 'GPT-6.1 Sol',
              limits: { max_context_window_tokens: 872000 },
              chat: { image_detail_original: false },
              codexMetadata: { context_window: 272000, max_context_window: 872000 },
            },
            {
              id: 'gpt-5.5',
              display_name: 'GPT-5.5',
              limits: { max_context_window_tokens: 272000 },
              chat: { image_detail_original: false },
              codexMetadata: { context_window: 272000, max_context_window: 272000 },
            },
            {
              id: 'future-model',
              display_name: 'Future Model',
              limits: { max_context_window_tokens: 600000 },
              chat: { image_detail_original: false },
              codexMetadata: { context_window: 80000, max_context_window: 600000 },
            },
            {
              id: 'uncapped-model',
              display_name: 'Uncapped Model',
              chat: { image_detail_original: false },
              codexMetadata: { context_window: 64000 },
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
    for (const [slug, context_window] of [['gpt-6.2-sol', 500000], ['gpt-6.2-astra', 272000]] as const) expect(bySlug[slug]).toMatchObject({
      context_window, max_context_window: 872000,
      service_tiers: [{ id: 'priority', name: 'Fast', description: 'Faster responses' }], additional_speed_tiers: ['fast'],
      input_modalities: ['text', 'image'], tool_mode: 'code_mode_only', apply_patch_tool_type: 'freeform',
      multi_agent_version: 'v2', multi_agent_reasoning_effort: 'xhigh',
      support_verbosity: true, default_verbosity: 'low', supports_reasoning_summary_parameter: true, supports_reasoning_summaries: true,
      supports_search_tool: true, supports_reasoning_effort_updates: true, experimental_supported_tools: ['clock', 'multi_agent_v2_in_code_mode'],
    });
    expect(bySlug['audio-model']).toMatchObject({ input_modalities: ['text', 'audio'], service_tiers: [{ id: 'ultrafast', name: 'Ultrafast', description: 'Account tier' }] });
    expect(bySlug).not.toHaveProperty('video-only');
    expect(bySlug['gpt-6.1-sol']).toMatchObject({ context_window: 272000, max_context_window: 872000, auto_compact_token_limit: null });
    expect(bySlug['gpt-5.5']).toMatchObject({ context_window: 272000, max_context_window: 272000 });
    expect(bySlug['future-model']).toMatchObject({ context_window: 80000, max_context_window: 600000, auto_compact_token_limit: null });
    expect(bySlug['future-model']).not.toHaveProperty('multi_agent_version');
    expect(bySlug['future-model']).not.toHaveProperty('base_instructions');
    expect(bySlug['future-model'].model_messages?.instructions_template).toContain('future-model');
    expect(bySlug['uncapped-model']).toMatchObject({ context_window: 64000 });
    expect(bySlug['uncapped-model']).not.toHaveProperty('max_context_window');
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
    const storedModels = await repo.upstreamModels.listByUpstream('up_codex');
    expect(storedModels.find(entry => entry.model.id === 'gpt-6.1-sol')?.model.limits.max_context_window_tokens).toBe(872000);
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
