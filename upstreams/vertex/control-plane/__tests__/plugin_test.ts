import { expect, test } from 'vitest';

import { vertexControlPlanePlugin } from '../src/index.ts';
import type { UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';
import {
  buildCreateUpstreamBodySchema,
  type BlueprintUpstreamRecordBase,
  type SerializedUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';
import { vertexUpstreamRegistration } from '@floway-dev/upstream-vertex';

const timestamp = '2026-04-29T00:00:00.000Z';

const credentials = JSON.stringify({
  type: 'authorized_user',
  client_id: 'client-id.apps.googleusercontent.com',
  client_secret: 'client-secret',
  refresh_token: 'refresh-token',
  quota_project_id: 'quota-project',
});

const manualModels: UpstreamModelConfig[] = [
  { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
  { kind: 'chat', upstreamModelId: 'claude-sonnet-4-5@20250929', publicModelId: 'claude-sonnet-4-5', endpoints: { anthropicMessages: {} } },
];

const createBody = (overrides: Record<string, unknown> = {}) => ({
  kind: 'vertex' as const,
  name: 'Vertex AI',
  hue: 210,
  config: { projectId: '', location: 'global', credentials },
  manual_models: manualModels,
  proxy_fallback_list: [{ id: 'direct_fetch' }],
  ...overrides,
});

const buildVertexRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_vertex_test',
  kind: 'vertex',
  name: 'Vertex AI',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: timestamp,
  updatedAt: timestamp,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 210,
  config: { projectId: '', location: 'global', credentials },
  state: null,
  ...overrides,
});

const serializeBase = (record: UpstreamRecord): SerializedUpstreamRecordBase => ({
  id: record.id,
  name: record.name,
  enabled: record.enabled,
  usage_refresh_interval_minutes: record.usageRefreshIntervalMinutes,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  option_overrides: record.optionOverrides,
  option_defaults: vertexControlPlanePlugin.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const blueprintBase = (): BlueprintUpstreamRecordBase => {
  const { hue: _hue, ...base } = serializeBase(buildVertexRecord({ id: '', name: '' }));
  return base;
};

test('Vertex plugin validates create payloads, resolves projectId from ADC, redacts credentials, and projects manual models', async () => {
  const schema = buildCreateUpstreamBodySchema([vertexControlPlanePlugin]);
  const parsed = schema.parse(createBody());

  const rawRecord = buildVertexRecord({ config: parsed.config });
  const normalizedConfig = vertexControlPlanePlugin.normalizeConfig(rawRecord);
  expect(normalizedConfig).toEqual({ projectId: 'quota-project', location: 'global', credentials });

  const validatedModels = vertexControlPlanePlugin.validateManualModels!(parsed.manual_models);
  expect(validatedModels.map(model => model.upstreamModelId)).toEqual(['gemini-2.5-pro', 'claude-sonnet-4-5@20250929']);

  const stored = buildVertexRecord({ config: normalizedConfig });
  const redacted = vertexControlPlanePlugin.serializeRedacted(serializeBase(stored), stored, validatedModels);
  expect(redacted.kind).toBe('vertex');
  expect(redacted.config).toEqual({ projectId: 'quota-project', location: 'global', credentialsSet: true });
  expect(redacted.manual_models.map(model => model.upstreamModelId)).toEqual(['gemini-2.5-pro', 'claude-sonnet-4-5@20250929']);
  expect(redacted.state).toBeNull();

  const blueprint = vertexControlPlanePlugin.serializeBlueprint(blueprintBase());
  expect(blueprint.kind).toBe('vertex');
  expect(blueprint.config).toEqual({ projectId: '', location: 'global', credentials: '' });
  expect(blueprint.manual_models).toEqual([]);
  expect(blueprint.state).toBeNull();

  const models = await vertexUpstreamRegistration.getModels(stored, {
    fetcher: () => Promise.reject(new Error('Vertex local-manual catalog must not issue network requests')),
    repo: stubUpstreamRuntimeRepo(),
    manualModels: validatedModels,
  });
  expect(models.map(model => model.id).toSorted()).toEqual(['claude-sonnet-4-5', 'gemini-2.5-pro']);
});

test('patching Vertex config keeps stored credentials when omitted and exposes full config via serializeFull', () => {
  const stored = buildVertexRecord({
    config: vertexControlPlanePlugin.normalizeConfig(buildVertexRecord()),
  });

  // Matches the generic PATCH config merge (shallow merge existing + patch)
  // followed by plugin `normalizeConfig`.
  const merged = {
    ...(stored.config as Record<string, unknown>),
    projectId: 'quota-project',
    location: 'us-east5',
    credentialsSet: true,
  };
  const updatedConfig = vertexControlPlanePlugin.normalizeConfig({ ...stored, config: merged });
  expect(updatedConfig).toEqual({ projectId: 'quota-project', location: 'us-east5', credentials });

  const updated = { ...stored, config: updatedConfig };
  const full = vertexControlPlanePlugin.serializeFull(serializeBase(updated), updated, manualModels);
  expect(full.config).toEqual({ projectId: 'quota-project', location: 'us-east5', credentials });
});

test('Vertex persisted access token state is redacted on serializeRedacted, survives location edits, and resets on credential change', () => {
  const initialConfig = vertexControlPlanePlugin.normalizeConfig(buildVertexRecord());
  const expiresAt = Date.now() + 3_600_000;
  const stored = buildVertexRecord({
    config: initialConfig,
    state: { accessToken: { token: 'ya29.secret-bearer', expiresAt } },
  });

  const redacted = vertexControlPlanePlugin.serializeRedacted(serializeBase(stored), stored, manualModels);
  expect(redacted.state).toEqual({ accessToken: { expiresAt } });
  expect(JSON.stringify(redacted)).not.toContain('ya29.secret-bearer');

  const full = vertexControlPlanePlugin.serializeFull(serializeBase(stored), stored, manualModels);
  expect(full.state).toEqual({ accessToken: { token: 'ya29.secret-bearer', expiresAt } });

  const locationEditedConfig = vertexControlPlanePlugin.normalizeConfig({
    ...stored,
    config: { projectId: 'quota-project', location: 'us-east5', credentials },
  });
  expect(vertexControlPlanePlugin.stateSurvivesConfigChange!(initialConfig, locationEditedConfig)).toBe(true);

  const rotatedCredentials = JSON.stringify({
    type: 'authorized_user',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'client-secret',
    refresh_token: 'refresh-token-rotated',
    quota_project_id: 'quota-project',
  });
  const rotatedConfig = vertexControlPlanePlugin.normalizeConfig({
    ...stored,
    config: { projectId: 'quota-project', location: 'us-east5', credentials: rotatedCredentials },
  });
  expect(vertexControlPlanePlugin.stateSurvivesConfigChange!(locationEditedConfig, rotatedConfig)).toBe(false);
});

test('Vertex plugin refuses configs and manual models the upstream cannot serve', () => {
  expect(() =>
    vertexControlPlanePlugin.normalizeConfig(
      buildVertexRecord({
        config: { projectId: 'my-project', location: 'global', credentials: '{"type":"external_account"}' },
      }),
    )).toThrow();

  expect(() =>
    vertexControlPlanePlugin.validateManualModels!([
      { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { openaiResponses: {} } },
    ])).toThrow();
});
