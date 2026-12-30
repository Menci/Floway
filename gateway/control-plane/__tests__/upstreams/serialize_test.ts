import { beforeEach, test } from 'vitest';

import { serializeUpstreamForExport } from '../../src/upstreams/serialize.ts';
import {
  blueprintUpstreamRecord,
  installTestUpstreamRegistrations,
  testUpstreamRegistry,
  upstreamRecordToFullJson,
  upstreamRecordToJson,
} from '../test-utils/app.ts';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import { STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';

const timestamp = '2026-04-29T00:00:00.000Z';

const manualModels: UpstreamModelConfig[] = [
  { upstreamModelId: 'gpt-5', kind: 'generation', endpoints: { openaiChatCompletions: {} } },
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
  optionOverrides: { openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled' },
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
  assertEquals(hybrid.option_overrides, { openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled' });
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

test('degraded and export serialization for unregistered kinds emit option_defaults: null without fabricating defaults', () => {
  const unregisteredRecord: UpstreamRecord = {
    ...baseRecord,
    id: 'up_unregistered',
    kind: 'offline-plugin',
    state: { refreshToken: 'rt-secret' },
  };

  const redacted = upstreamRecordToJson(unregisteredRecord, manualModels) as unknown as Record<string, unknown>;
  assertEquals(redacted.kind, 'offline-plugin');
  assertEquals(redacted.option_defaults, null);
  assertEquals(redacted.pluginUnavailable, true);
  assertEquals(redacted.config, {});
  assertEquals(redacted.state, null);
  assertEquals('manual_models' in redacted, false);

  const full = upstreamRecordToFullJson(unregisteredRecord, manualModels) as unknown as Record<string, unknown>;
  assertEquals(full.kind, 'offline-plugin');
  assertEquals(full.option_defaults, null);
  assertEquals(full.pluginUnavailable, true);
  assertEquals(full.config, unregisteredRecord.config);
  assertEquals(full.state, null);
  assertEquals('manual_models' in full, false);

  const exportedWithManual = serializeUpstreamForExport(
    testUpstreamRegistry,
    unregisteredRecord,
    manualModels,
  ) as unknown as Record<string, unknown>;
  assertEquals(exportedWithManual.kind, 'offline-plugin');
  assertEquals(exportedWithManual.option_defaults, null);
  assertEquals('pluginUnavailable' in exportedWithManual, false);
  assertEquals(exportedWithManual.config, unregisteredRecord.config);
  assertEquals(exportedWithManual.state, unregisteredRecord.state);
  assertEquals(exportedWithManual.manual_models, manualModels);

  const exportedEmptyManual = serializeUpstreamForExport(
    testUpstreamRegistry,
    unregisteredRecord,
    [],
  ) as unknown as Record<string, unknown>;
  assertEquals(exportedEmptyManual.option_defaults, null);
  assertEquals('manual_models' in exportedEmptyManual, false);
});
