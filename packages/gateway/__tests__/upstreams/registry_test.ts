import { expect, test } from 'vitest';

import { initUpstreamPlugins } from '../../src/data-plane/pipelines/common/lib/plugins.ts';
import { flagDefaultsForKind, getUpstreamModule } from '../../src/upstreams/registry.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { buildCopilotUpstreamRecord, buildCustomUpstreamRecord, setupAppTest } from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamPlugin } from '@floway-dev/upstream';
import { copilotUpstreamModule } from '@floway-dev/upstream-copilot';
import { customUpstreamModule } from '@floway-dev/upstream-custom';

test('listCatalog returns enabled upstreams in sort order and silently drops deleted whitelist ids', async () => {
  const { githubAccount, repo } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_custom', sortOrder: 1 }));
  await saveUpstreamForTest(repo.upstreams, {
    id: 'up_azure',
    kind: 'azure',
    name: 'Azure Resource',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 2,
    createdAt: '2026-05-21T00:00:00.000Z',
    updatedAt: '2026-05-21T00:00:00.000Z',
    config: {
      endpoint: 'https://example.openai.azure.com',
      apiKey: 'az-key',
    },
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    state: null,
  }, {
    manualModels: [{ upstreamModelId: 'gpt-prod', kind: 'chat', endpoints: { openaiChatCompletions: {} } }],
  });
  await saveUpstreamForTest(repo.upstreams, buildCopilotUpstreamRecord(githubAccount, { id: 'up_copilot', name: 'Copilot Row', sortOrder: 3 }));
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_disabled', enabled: false, usageRefreshIntervalMinutes: 0, sortOrder: 0 }));

  const all = await repo.upstreamModels.listCatalog(null);
  assertEquals(all.upstreams.map(upstream => upstream.id), ['up_custom', 'up_azure', 'up_copilot']);

  // Deleting an upstream does not prune the caps that reference it, so a
  // dangling id narrows the cap instead of failing the principal's requests.
  const filtered = await repo.upstreamModels.listCatalog({
    include: ['up_ghost', 'up_copilot', 'up_custom'],
    preserveIncludeOrder: true,
  });
  assertEquals(filtered.upstreams.map(upstream => upstream.id), ['up_copilot', 'up_custom']);
});

test('getUpstreamModule prefers mounted plugins and falls back to static modules', () => {
  initUpstreamPlugins([]);
  expect(getUpstreamModule('copilot')).toBe(copilotUpstreamModule);
  expect(getUpstreamModule('custom')).toBe(customUpstreamModule);
  expect(flagDefaultsForKind('custom')).toBe(customUpstreamModule.defaultFlags);

  const mountedCopilot: UpstreamPlugin = {
    kind: 'copilot',
    ...copilotUpstreamModule,
    defaultFlags: { ...copilotUpstreamModule.defaultFlags },
    pipelines: {},
  };
  try {
    initUpstreamPlugins([mountedCopilot]);
    expect(getUpstreamModule('copilot')).toBe(mountedCopilot);
    expect(flagDefaultsForKind('copilot')).toBe(mountedCopilot.defaultFlags);
    expect(getUpstreamModule('custom')).toBe(customUpstreamModule);
  } finally {
    initUpstreamPlugins([]);
  }
});
