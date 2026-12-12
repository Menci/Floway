import { expect, test } from 'vitest';

import { buildMockUpstreamRecord, requestApp, setupAppTest } from '../test-utils/app.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-repo';
import { seedModelsCache, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModelConfig } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const listingManualModels = (id: string): UpstreamModelConfig[] => [{
  upstreamModelId: `model-${id}`,
  kind: 'chat',
  limits: { max_context_window_tokens: id === 'a' ? 100_000 : 200_000 },
  endpoints: id === 'a' ? { openaiChatCompletions: {} } : { anthropicMessages: {} },
}];

test('restricted data-plane aliases keep gateway-wide metadata and caller-scoped targets', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.modelAliases.deleteAll();
  await repo.upstreams.deleteAll();
  for (const [id, host, sortOrder] of [['a', 'a.example.com', 0], ['b', 'b.example.com', 1]] as const) {
    const upstream = buildMockUpstreamRecord({
      id,
      name: id,
      sortOrder,
      config: {
        baseUrl: `https://${host}`,
        apiKey: 'sk',
        endpoints: id === 'a' ? { openaiChatCompletions: {} } : { anthropicMessages: {} },
        modelsFetch: { enabled: false },
      },
    });
    const manualModels = listingManualModels(id);
    await saveUpstreamForTest(repo.upstreams, upstream, { manualModels });
    const persisted = await repo.upstreams.getById(id);
    if (persisted === null) throw new Error(`Missing upstream ${id}`);
    await seedModelsCache(repo.upstreams, id, {
      version: persisted.version,
      revision: MODEL_CATALOG_REVISION,
      fetchedAt: 1,
      models: manualModels.map(model => stubUpstreamModel({
        id: model.upstreamModelId,
        upstreamModelId: model.upstreamModelId,
        kind: model.kind,
        limits: model.limits ?? {},
        endpoints: model.endpoints ?? { openaiChatCompletions: {} },
      })),
    });
  }
  await repo.accessRecords.deleteByPrincipal({ kind: 'user', id: apiKey.userId });
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId: 'a' },
    sortOrder: 0,
    values: { 'Model.Use': true },
  });
  await repo.modelAliases.insert({
    id: 'alias',
    name: 'mix',
    kind: 'chat',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: true,
    targets: [{ target_model_id: 'model-a', rules: {} }, { target_model_id: 'model-b', rules: {} }],
    announcedMetadata: null,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  await repo.apiKeys.save({
    id: 'admin-key',
    userId: 1,
    name: 'Admin',
    key: 'raw-admin-key',
    serverSecret: '00'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
    enabled: true,
    randomizeUpstreams: false,
  });
  await repo.apiKeys.save({
    id: 'admin-restricted-key',
    userId: 1,
    name: 'Restricted admin',
    key: 'raw-admin-restricted-key',
    serverSecret: '01'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: ['b'],
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
    enabled: true,
    randomizeUpstreams: false,
  });

  const aliasFor = async (key: string) => {
    const response = await requestApp('/v1/models', { headers: { 'x-api-key': key } });
    assertEquals(response.status, 200);
    const body = await response.json() as { data: Array<{ id: string; limits: { max_context_window_tokens?: number }; endpoints: object; aliasedFrom?: { targets: unknown[] } }> };
    return body.data.find(model => model.id === 'mix')!;
  };
  const restricted = await aliasFor(apiKey.key);
  const admin = await aliasFor('raw-admin-key');
  const restrictedAdmin = await aliasFor('raw-admin-restricted-key');

  expect(restricted.limits).toEqual(admin.limits);
  expect(restricted.endpoints).toEqual(admin.endpoints);
  expect(restrictedAdmin.limits).toEqual(admin.limits);
  expect(restrictedAdmin.endpoints).toEqual(admin.endpoints);
  expect(restricted.aliasedFrom?.targets).toHaveLength(1);
  expect(admin.aliasedFrom?.targets).toHaveLength(2);
  expect(restrictedAdmin.aliasedFrom?.targets).toHaveLength(1);
});
