import { beforeEach, test } from 'vitest';

import {
  blueprintUpstreamRecord,
  installTestUpstreamRegistrations,
  upstreamRecordToFullJson,
  upstreamRecordToJson,
} from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';

const timestamp = '2026-04-29T00:00:00.000Z';

const manualModels: UpstreamModelConfig[] = [
  { upstreamModelId: 'gpt-5', kind: 'chat', endpoints: { openaiChatCompletions: {} } },
];

const baseRecord: UpstreamRecord = {
  id: 'up_custom_test',
  kind: 'custom',
  name: 'Custom Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 10,
  createdAt: timestamp,
  updatedAt: timestamp,
  optionOverrides: { vendorDialect: 'deepseek' },
  disabledPublicModelIds: ['disabled-model'],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: 'https://api.example.com',
    apiKey: 'sk-secret-token-12345',
    endpoints: { openaiChatCompletions: {}, openaiResponses: {} },
    modelsFetch: { enabled: true, endpoint: '/models' },
  },
  state: null,
};

beforeEach(() => {
  installTestUpstreamRegistrations();
});

test('serializeUpstreamRedacted redacts config and state secrets and includes manual_models only for manual-capable registrations', () => {
  const hybrid = upstreamRecordToJson(baseRecord, manualModels);
  assertEquals(hybrid.kind, 'custom');
  assertEquals('apiKey' in hybrid.config, false);
  assertEquals(hybrid.config.apiKeySet, true);
  assertEquals(hybrid.config.baseUrl, 'https://api.example.com');
  assertEquals(hybrid.option_overrides, { vendorDialect: 'deepseek' });
  assertEquals(hybrid.option_defaults, STUB_UPSTREAM_OPTIONS);
  assertEquals(hybrid.manual_models, manualModels);

  const remote = upstreamRecordToJson({
    ...baseRecord,
    id: 'up_remote_test',
    kind: 'copilot',
    state: { secret: 'state-token-secret', account: 'octo' },
  }, manualModels);
  assertEquals(remote.kind, 'copilot');
  assertEquals('apiKey' in remote.config, false);
  assertEquals(remote.config.apiKeySet, true);
  assertEquals(remote.state, { account: 'octo', secretSet: true });
  assertEquals('manual_models' in remote, false);
  assertEquals(JSON.stringify(remote).includes('sk-secret-token-12345'), false);
  assertEquals(JSON.stringify(remote).includes('state-token-secret'), false);
});

test('serializeUpstreamFull preserves raw config secrets, state, and manual_models', () => {
  const remote = upstreamRecordToFullJson({
    ...baseRecord,
    id: 'up_remote_full',
    kind: 'copilot',
    state: { secret: 'state-token-secret', account: 'octo' },
  });
  assertEquals(remote.config.apiKey, 'sk-secret-token-12345');
  assertEquals(remote.state, { secret: 'state-token-secret', account: 'octo' });

  const localManual = upstreamRecordToFullJson({
    ...baseRecord,
    id: 'up_local_full',
    kind: 'azure',
  }, manualModels);
  assertEquals(localManual.config.apiKey, 'sk-secret-token-12345');
  assertEquals(localManual.manual_models, manualModels);
});

test('serializeUpstreamBlueprint omits hue and delegates kind-specific defaults', () => {
  const hybridBlueprint = blueprintUpstreamRecord('custom');
  assertEquals('hue' in hybridBlueprint, false);
  assertEquals(hybridBlueprint.kind, 'custom');
  assertEquals(hybridBlueprint.option_defaults, STUB_UPSTREAM_OPTIONS);
  assertEquals(hybridBlueprint.state, null);
  assertEquals(hybridBlueprint.manual_models, []);

  const remoteBlueprint = blueprintUpstreamRecord('copilot');
  assertEquals('hue' in remoteBlueprint, false);
  assertEquals(remoteBlueprint.kind, 'copilot');
  assertEquals('manual_models' in remoteBlueprint, false);

  const localBlueprint = blueprintUpstreamRecord('azure');
  assertEquals('hue' in localBlueprint, false);
  assertEquals(localBlueprint.kind, 'azure');
  assertEquals(localBlueprint.manual_models, []);
});
