import { expect, test } from 'vitest';

import { customControlPlaneRegistration } from '../src/index.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import type { UpstreamRecord } from '@floway-dev/upstream';
import {
  createUpstreamControlPlaneRegistry,
  validateCreateUpstreamBody,
  type BlueprintUpstreamRecordBase,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

const timestamp = '2026-04-29T00:00:00.000Z';

const baseConfig = {
  baseUrl: 'https://custom.example.com',
  apiKey: 'sk-custom-secret',
  endpoints: { openaiResponses: {} },
  ingressHeadersRules: [],
  modelsFetch: { enabled: false, authStyle: 'bearer' as const },
};

const createBody = (configOverrides: Record<string, unknown> = {}) => ({
  kind: 'custom' as const,
  name: 'Custom upstream',
  hue: 210,
  config: { ...baseConfig, ...configOverrides },
  proxy_fallback_list: [{ id: 'direct_fetch' }],
});

const buildCustomRecord = (config: Record<string, unknown>): UpstreamRecord => ({
  id: 'up_custom_test',
  kind: 'custom',
  name: 'Custom upstream',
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
  config,
  state: null,
});

const serializeBase = (record: UpstreamRecord): BlueprintUpstreamRecordBase & { hue: number } => ({
  id: record.id,
  name: record.name,
  enabled: record.enabled,
  usage_refresh_interval_minutes: record.usageRefreshIntervalMinutes,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  option_overrides: record.optionOverrides,
  option_defaults: customControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const blueprintBase = (): BlueprintUpstreamRecordBase => {
  const { hue: _hue, ...base } = serializeBase(buildCustomRecord(baseConfig));
  return base;
};

test('Custom registration validates, serializes, and blueprints openaiResponsesRetentionSeconds', () => {
  const registry = createUpstreamControlPlaneRegistry([customControlPlaneRegistration]);
  expect(validateCreateUpstreamBody(registry, createBody({ openaiResponsesRetentionSeconds: -5 })).ok).toBe(false);

  const parsed = validateCreateUpstreamBody(registry, createBody({ openaiResponsesRetentionSeconds: 86400 }));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  const normalized = customControlPlaneRegistration.normalizeConfig(buildCustomRecord(parsed.data.config as Record<string, unknown>));
  const stored = buildCustomRecord(normalized as Record<string, unknown>);

  const redacted = customControlPlaneRegistration.serializeRedacted(serializeBase(stored), stored, []);
  expect(redacted.config.openaiResponsesRetentionSeconds).toBe(86400);
  expect(redacted.config.apiKeySet).toBe(true);

  const blueprint = customControlPlaneRegistration.serializeBlueprint(blueprintBase());
  expect(blueprint.config.openaiResponsesRetentionSeconds).toBe(0);
});

test('Custom registration validates, serializes, and defaults openaiResponsesWebSocket', () => {
  const registry = createUpstreamControlPlaneRegistry([customControlPlaneRegistration]);
  expect(validateCreateUpstreamBody(registry, createBody({ openaiResponsesWebSocket: 'yes' })).ok).toBe(false);

  const parsed = validateCreateUpstreamBody(registry, createBody({ openaiResponsesWebSocket: true }));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  const normalized = customControlPlaneRegistration.normalizeConfig(buildCustomRecord(parsed.data.config as Record<string, unknown>));
  const stored = buildCustomRecord(normalized as Record<string, unknown>);
  const redacted = customControlPlaneRegistration.serializeRedacted(serializeBase(stored), stored, []);
  expect(redacted.config.openaiResponsesWebSocket).toBe(true);
});

test('Custom registration validates, patches, serializes, and blueprints metadataProviders', () => {
  const registry = createUpstreamControlPlaneRegistry([customControlPlaneRegistration]);
  expect(validateCreateUpstreamBody(registry, createBody({ metadataProviders: ['acme.meta:a', 'acme.meta:a'] })).ok).toBe(false);
  expect(validateCreateUpstreamBody(registry, createBody({ metadataProviders: [''] })).ok).toBe(false);

  const parsed = validateCreateUpstreamBody(registry, createBody({ metadataProviders: ['acme.meta:a', 'acme.meta:b'] }));
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  const normalized = customControlPlaneRegistration.normalizeConfig(buildCustomRecord(parsed.data.config as Record<string, unknown>));
  const stored = buildCustomRecord(normalized as Record<string, unknown>);

  expect(customControlPlaneRegistration.serializeRedacted(serializeBase(stored), stored, []).config.metadataProviders).toEqual([
    'acme.meta:a',
    'acme.meta:b',
  ]);
  expect(customControlPlaneRegistration.serializeFull(serializeBase(stored), stored, []).config.metadataProviders).toEqual([
    'acme.meta:a',
    'acme.meta:b',
  ]);
  expect('metadataProviders' in customControlPlaneRegistration.serializeBlueprint(blueprintBase()).config).toBe(false);

  // mergeConfigPatch preserves when omitted and clears on null or []
  const kept = customControlPlaneRegistration.mergeConfigPatch!(stored, { baseUrl: 'https://next.example.com' });
  expect((kept as { metadataProviders?: string[] }).metadataProviders).toEqual(['acme.meta:a', 'acme.meta:b']);

  const clearedByNull = customControlPlaneRegistration.mergeConfigPatch!(stored, { metadataProviders: null });
  expect('metadataProviders' in (clearedByNull as Record<string, unknown>)).toBe(false);

  const clearedByEmpty = customControlPlaneRegistration.mergeConfigPatch!(stored, { metadataProviders: [] });
  expect('metadataProviders' in (clearedByEmpty as Record<string, unknown>)).toBe(false);
});

test('GET /metadata-providers returns enabled healthy plugins declared metadata providers from repo', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);

  const insertPlugin = async (
    id: string,
    manifest: Record<string, unknown>,
    overrides: Partial<{ enabled: boolean; archiveIncompatible: boolean; serverStatus: 'active' | 'incompatible' | 'failed' | null }> = {},
  ) => {
    await repo.plugins.insert({
      id,
      name: id,
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      archiveKey: `plugins/${id}/a.flwplg`,
      manifestJson: JSON.stringify(manifest),
      enabled: overrides.enabled ?? true,
      archiveIncompatible: overrides.archiveIncompatible ?? false,
      archiveDiagnosticsJson: null,
      serverStatus: overrides.serverStatus === undefined ? null : overrides.serverStatus,
      serverDiagnosticsJson: null,
      serverCompatFingerprint: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  };

  await insertPlugin('acme.standby', {
    schemaVersion: 2,
    id: 'acme.standby',
    server: { entry: 'server/index.mjs' },
    contributions: {
      customModelMetadata: [
        { id: 'acme.standby:pricing', displayName: 'Acme Pricing' },
      ],
    },
  });
  await insertPlugin('acme.disabled', {
    schemaVersion: 2,
    id: 'acme.disabled',
    server: { entry: 'server/index.mjs' },
    contributions: {
      customModelMetadata: [{ id: 'acme.disabled:off', displayName: 'Disabled Provider' }],
    },
  }, { enabled: false });
  await insertPlugin('acme.failed', {
    schemaVersion: 2,
    id: 'acme.failed',
    server: { entry: 'server/index.mjs' },
    contributions: {
      customModelMetadata: [{ id: 'acme.failed:broken', displayName: 'Broken Provider' }],
    },
  }, { serverStatus: 'failed' });

  const deps: UpstreamControlPlaneRouteDeps = {
    fullUpstreamActionError: () => Promise.resolve(null),
    saveUpstream: () => Promise.reject(new Error('unused')),
  };
  const routes = customControlPlaneRegistration.createRoutes!(deps);
  const res = await routes.request('/metadata-providers');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    providers: [
      { id: 'acme.standby:pricing', displayName: 'Acme Pricing', pluginId: 'acme.standby' },
    ],
  });
});
