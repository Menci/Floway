import { test } from 'vitest';

import {
  buildMockUpstreamRecord,
  mockModelsResponse,
  requestAppWithWarmModels,
  setupAppTest,
} from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { assert, assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const modelsFetchHandler = (request: Request): Response => {
  const url = new URL(request.url);
  if (url.hostname === 'remote.example.com' && url.pathname === '/models') {
    return jsonResponse(mockModelsResponse([
      { id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4', endpoints: { anthropicMessages: {} } },
    ]));
  }
  if (url.hostname === 'hybrid.example.com' && url.pathname === '/models') {
    return jsonResponse(mockModelsResponse([
      { id: 'hybrid-model', endpoints: { openaiChatCompletions: {} } },
    ]));
  }
  throw new Error(`Unhandled fetch ${request.url}`);
};

test('/api/models exposes each upstream as { kind, id } so multi-upstream models are unambiguous', async () => {
  const { apiKey, repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_remote_models',
    kind: 'copilot',
    name: 'Remote Upstream',
    sortOrder: 0,
    config: { baseUrl: 'https://remote.example.com', apiKey: 'sk-r' },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_hybrid_models',
    kind: 'custom',
    name: 'Hybrid Upstream',
    sortOrder: 100,
    config: { baseUrl: 'https://hybrid.example.com', apiKey: 'sk-h' },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_local_models',
    kind: 'azure',
    name: 'Local Models',
    sortOrder: 200,
    proxyFallbackList: [],
  }), {
    manualModels: [{
      upstreamModelId: 'local-model',
      publicModelId: 'local-public',
      kind: 'generation',
      endpoints: { openaiResponses: {} },
    }],
  });

  await withMockedFetch(modelsFetchHandler, async () => {
    const response = await requestAppWithWarmModels('/api/models', { headers: { 'x-api-key': apiKey.key } });
    assertEquals(response.status, 200);
    const body = (await response.json()) as { data: Array<Record<string, unknown>> };

    assertEquals(body.data.find(model => model.id === 'claude-sonnet-4')?.upstreams, [{ kind: 'copilot', id: 'up_remote_models', name: 'Remote Upstream', hue: 210 }]);
    assertEquals(body.data.find(model => model.id === 'hybrid-model')?.upstreams, [{ kind: 'custom', id: 'up_hybrid_models', name: 'Hybrid Upstream', hue: 210 }]);
    assertEquals(body.data.find(model => model.id === 'local-public')?.upstreams, [{ kind: 'azure', id: 'up_local_models', name: 'Local Models', hue: 210 }]);
  });
});

test('/api/models — admin sees raw alias.targets; non-admin sees the caller-narrowed projection', async () => {
  // Wire an alias with a typo target + one real target. Admin must see
  // the typo (so the alias-edit dialog can render it for fixing); a
  // non-admin who can reach the real target must see only that target
  // — never the typo, never out-of-cap target ids.
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_hybrid_models',
    kind: 'custom',
    name: 'Hybrid Upstream',
    sortOrder: 100,
    config: { baseUrl: 'https://hybrid.example.com', apiKey: 'sk-h' },
  }));
  await repo.modelAliases.insert({
    id: 'alias_mix',
    name: 'mix',
    kind: 'generation',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: true,
    targets: [
      { target_model_id: 'hybrid-model', rules: {} },
      { target_model_id: 'typo-no-such-model', rules: {} },
    ],
    announcedMetadata: null,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  const nonAdminSession = (await repo.sessions.create(2, null)).id;

  await withMockedFetch(modelsFetchHandler, async () => {
    const adminResponse = await requestAppWithWarmModels('/api/models', { headers: { 'x-floway-session': adminSession } });
    assertEquals(adminResponse.status, 200);
    const adminBody = (await adminResponse.json()) as { data: Array<{ id: string; aliasedFrom?: { targets: Array<{ target_model_id: string }> } }> };
    const adminMix = adminBody.data.find(m => m.id === 'mix');
    assert(adminMix !== undefined);
    assertEquals(
      adminMix!.aliasedFrom?.targets.map(t => t.target_model_id),
      ['hybrid-model', 'typo-no-such-model'],
    );

    const nonAdminResponse = await requestAppWithWarmModels('/api/models', { headers: { 'x-floway-session': nonAdminSession } });
    assertEquals(nonAdminResponse.status, 200);
    const nonAdminBody = (await nonAdminResponse.json()) as { data: Array<{ id: string; aliasedFrom?: { targets: Array<{ target_model_id: string }> } }> };
    const nonAdminMix = nonAdminBody.data.find(m => m.id === 'mix');
    assert(nonAdminMix !== undefined);
    // Typo `typo-no-such-model` is hidden; only the reachable target is exposed.
    assertEquals(
      nonAdminMix!.aliasedFrom?.targets.map(t => t.target_model_id),
      ['hybrid-model'],
    );
  });
});
