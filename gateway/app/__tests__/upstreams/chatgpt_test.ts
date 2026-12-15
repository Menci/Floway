import { expect, test } from 'vitest';

import { buildMockUpstreamRecord, requestApp, requestAppWithWarmModels, setupAppTest, sseOpenAIResponsesResponse } from '../test-utils/app.ts';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const id = 'gpt-6.3-astra';
const supported = ['low', 'medium', 'high', 'xhigh', 'max'];
const presets = [...supported, 'ultra', 'persistent'];
const timestamp = '2026-11-20T00:00:00.000Z';

const setupChatGPT = async () => {
  const { apiKey, repo } = await setupAppTest({
    upstream: buildMockUpstreamRecord({
      kind: 'chatgpt',
      config: { accounts: [{ email: null, chatgptAccountId: 'acc', chatgptUserId: null, planType: 'free' }] },
      state: {
        accounts: [{
          chatgptAccountId: 'acc', refresh_token: null, state: 'active', state_updated_at: timestamp,
          openaiDeviceId: '11111111-2222-4333-8444-555555555555', quotaSnapshot: null,
          accessToken: { token: 'test', expiresAt: null, refreshedAt: timestamp },
        }],
      },
    }),
  });
  await repo.modelAliases.deleteAll();
  return { repo, authorization: `Bearer ${apiKey.key}` };
};

const remoteModels = () => jsonResponse({
  models: [id, 'other'].map(slug => ({
    slug, display_name: slug, context_window: 272000,
    supported_reasoning_levels: (slug === id ? presets : supported).map(effort => ({ effort, description: effort })),
    default_reasoning_level: 'medium',
  })),
});

test('the ChatGPT catalog enables Persistent only on compatible Codex routes and unpinned aliases', async () => {
  const { repo, authorization } = await setupChatGPT();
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
      sortOrder: 0, createdAt: timestamp, updatedAt: timestamp,
    });
  }
  await withMockedFetch(request => {
    if (new URL(request.url).pathname.endsWith('/codex/models')) return remoteModels();
    // The 0.177.0 snapshot supports v2 Ultra but predates Astra.
    expect(request.url).toContain('/rust-v0.177.0/');
    return jsonResponse({
      models: [{
        slug: 'client-model', multi_agent_version: 'v2', supported_reasoning_levels: [{ effort: 'ultra', description: 'Ultra' }],
      }],
    });
  }, async () => {
    const response = await requestAppWithWarmModels('/v1/models?client_version=0.177.0', {
      headers: { authorization, 'user-agent': 'codex_cli_rs/0.177.0' },
    });
    expect(response.status).toBe(200);
    const { models } = await response.json() as { models: { slug: string; supported_reasoning_levels: { effort: string }[] }[] };
    expect(models.map(model => model.slug).sort()).toEqual([id, 'other', 'native', 'mixed', 'pinned', `other/${id}`].sort());
    expect(models.filter(model => model.supported_reasoning_levels.some(level => level.effort === 'persistent'))
      .map(model => model.slug).sort()).toEqual([id, 'native']);
    const astra = models.find(model => model.slug === id)!;
    expect(astra.supported_reasoning_levels.map(level => level.effort)).toEqual(presets);
    expect(astra).toMatchObject({ multi_agent_reasoning_effort: 'xhigh', default_reasoning_level: 'medium' });
    expect(astra).toHaveProperty('model_messages.persistent_instructions');
    expect(astra).toHaveProperty('model_messages.persistent_turn_budget');
  });
});

test('public ChatGPT efforts and a resolved Persistent request reach Responses unchanged', async () => {
  const { authorization } = await setupChatGPT();
  const sent: unknown[] = [];
  await withMockedFetch(async request => {
    if (new URL(request.url).pathname.endsWith('/codex/models')) return remoteModels();
    expect(new URL(request.url).pathname).toMatch(/\/codex\/responses$/);
    sent.push(await request.json());
    return sseOpenAIResponsesResponse({
      id: 'response', object: 'response', model: id, status: 'completed', created_at: 1,
      output: [{ id: 'msg', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    });
  }, async () => {
    const catalog = await requestAppWithWarmModels('/v1/models', { headers: { authorization } });
    expect(catalog.status).toBe(200);
    const { data } = await catalog.json() as { data: { id: string; chat: { reasoning: { effort: { supported: string[] } } } }[] };
    const astra = data.find(model => model.id === id)!;
    expect(astra).not.toHaveProperty('upstreamData');
    expect(astra.chat.reasoning.effort).toEqual({ supported, default: 'medium' });
    const post = async (path: string, body: object) => await requestApp(path, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, stream: false, ...body }),
    });
    for (const effort of astra.chat.reasoning.effort.supported) {
      expect((await post('/v1/responses', { input: 'hi', reasoning: { effort } })).status).toBe(200);
      expect(sent.at(-1)).toMatchObject({ model: id, reasoning: { effort } });
    }
    const reasoning = { effort: 'disabled', context: 'all_turns' };
    const instructions = '<persistent_mode>Keep working</persistent_mode>';
    const input = [{ role: 'developer', content: instructions }, { role: 'user', content: 'hi' }];
    expect((await post('/v1/responses', { input, reasoning })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ reasoning, input: [{ role: 'developer' }, { role: 'user' }] });
    expect(JSON.stringify(sent.at(-1))).toContain(instructions);
    const messages = [{ role: 'user', content: 'hi' }];
    expect((await post('/v1/chat/completions', { messages, reasoning_effort: 'high' })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ model: id, reasoning: { effort: 'high' } });
    for (const effort of ['ultra', 'persistent']) {
      expect((await post('/v1/responses', { input: 'hi', reasoning: { effort } })).status).toBe(400);
      expect((await post('/v1/chat/completions', { messages, reasoning_effort: effort })).status).toBe(400);
    }
    expect(sent).toHaveLength(supported.length + 2);
  });
});
