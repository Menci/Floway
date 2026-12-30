import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { CustomModelMetadataPluginDriver } from '../../src/plugins/custom-model-metadata-driver.ts';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginFileStore,
  type PluginKvStore,
  type PluginLocalizedText,
  type PluginManifest,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { customModelMetadataRegistry } from '@floway-dev/upstream-custom';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

const stubKv = {} as PluginKvStore;
const stubFiles = {} as PluginFileStore;

const makeManifest = (
  providers: Array<{ id: string; displayName: PluginLocalizedText }>,
  pluginId = 'acme.meta',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: pluginId,
  name: 'Acme Metadata',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { customModelMetadata: providers },
  server: { entry: 'server/index.mjs' },
});

interface TestMetaPluginContext {
  readonly registerCustomModelMetadata: (id: unknown, enricher: unknown) => void;
}

const runDriverSession = (
  driver: CustomModelMetadataPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly (readonly [unknown, unknown])[],
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: PluginServerContext & Record<string, unknown> = { pluginId, kv: stubKv, files: stubFiles };
  session.attachContext(ctx);
  for (const [id, enricher] of registrations) {
    (ctx as unknown as TestMetaPluginContext).registerCustomModelMetadata(id, enricher);
  }
  return mode === 'activate' ? session.activate() : session.preflight();
};

describe('CustomModelMetadataPluginDriver', () => {
  let driver: CustomModelMetadataPluginDriver;

  beforeEach(() => {
    customModelMetadataRegistry.resetForTesting();
    driver = new CustomModelMetadataPluginDriver();
  });

  afterEach(() => {
    customModelMetadataRegistry.resetForTesting();
  });

  test('preflights without mutating registry, activates with scoped storage, preserves localized displayName, and deactivates cleanly', () => {
    const localizedName = { en: 'Acme Pricing', 'zh-Hans': 'Acme 定价' };
    const manifest = makeManifest([{ id: 'acme.meta:pricing', displayName: localizedName }]);
    const enricher: CustomModelMetadataEnricher = entries => entries.map(entry => entry.model);

    expect(driver.listDeclaredContributions(manifest)).toEqual([
      { id: 'acme.meta:pricing', displayName: localizedName },
    ]);

    const preflight = runDriverSession(driver, 'acme.meta', manifest, [['acme.meta:pricing', enricher]], 'preflight');
    expect(preflight.hasDeclaredContributions).toBe(true);
    expect(preflight.hasActiveContributions).toBe(true);
    expect(preflight.hasErrors).toBe(false);
    expect(preflight.overlayChanged).toBe(false);
    expect(customModelMetadataRegistry.find('acme.meta:pricing')).toBeUndefined();

    const activated = runDriverSession(driver, 'acme.meta', manifest, [['acme.meta:pricing', enricher]], 'activate');
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    const registered = customModelMetadataRegistry.find('acme.meta:pricing');
    expect(registered?.pluginId).toBe('acme.meta');
    expect(registered?.enricher).toBe(enricher);
    expect(registered?.storage.kv).toBe(stubKv);
    expect(registered?.storage.files).toBe(stubFiles);

    expect(driver.deactivate('acme.meta')).toBe(true);
    expect(driver.deactivate('acme.meta')).toBe(false);
    expect(customModelMetadataRegistry.find('acme.meta:pricing')).toBeUndefined();
  });

  test('rejects non-function enrichers, undeclared providers, missing registrations, and duplicates', () => {
    const manifest = makeManifest([{ id: 'acme.meta:pricing', displayName: 'Acme Pricing' }]);

    const nonFunction = runDriverSession(
      driver,
      'acme.meta',
      manifest,
      [['acme.meta:pricing', 'not-a-function']],
      'preflight',
    );
    expect(nonFunction.hasActiveContributions).toBe(false);
    expect(nonFunction.hasErrors).toBe(true);
    expect(nonFunction.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta:pricing')).toBe(true);

    const identity: CustomModelMetadataEnricher = entries => entries.map(entry => entry.model);
    const undeclared = runDriverSession(
      driver,
      'acme.meta',
      manifest,
      [['acme.meta:other', identity]],
      'preflight',
    );
    expect(undeclared.hasActiveContributions).toBe(false);
    expect(undeclared.hasErrors).toBe(true);
    expect(undeclared.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta:other')).toBe(true);
    expect(undeclared.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta:pricing')).toBe(true);

    const duplicate = runDriverSession(
      driver,
      'acme.meta',
      manifest,
      [['acme.meta:pricing', identity], ['acme.meta:pricing', identity]],
      'preflight',
    );
    expect(duplicate.hasActiveContributions).toBe(true);
    expect(duplicate.hasErrors).toBe(true);
    expect(duplicate.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta:pricing')).toBe(true);
  });

  test('inspects usage across custom upstreams, blocks dropping referenced providers on update, and resolves lazy lease matches', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_custom_1',
      kind: 'custom',
      name: 'Custom Alpha',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 120,
      config: {
        baseUrl: 'https://alpha.example.com',
        apiKey: '',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: true, authStyle: 'bearer' },
        metadataProviders: ['acme.meta:pricing'],
      },
      state: null,
    });
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_custom_disabled_fetch',
      kind: 'custom',
      name: 'Custom Fetch Off',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 140,
      config: {
        baseUrl: 'https://disabled-fetch.example.com',
        apiKey: '',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: false, authStyle: 'bearer' },
        metadataProviders: ['beta.meta:limits'],
      },
      state: null,
    });
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_other',
      kind: 'copilot',
      name: 'Copilot',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 200,
      config: { metadataProviders: ['acme.meta:pricing'] },
      state: null,
    });

    const manifestA = makeManifest([{ id: 'acme.meta:pricing', displayName: 'Pricing' }], 'acme.meta');
    const manifestB = makeManifest([{ id: 'beta.meta:limits', displayName: 'Limits' }], 'beta.meta');

    const listSpy = vi.spyOn(repo.upstreams, 'list');
    const usage = await driver.inspectUsage(new Map([
      [manifestA.id, manifestA],
      [manifestB.id, manifestB],
    ]), repo);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(usage.get('acme.meta')).toEqual([{
      contributionType: 'customModelMetadata',
      contributionId: 'acme.meta:pricing',
      resourceId: 'up_custom_1',
      resourceName: 'Custom Alpha',
    }]);
    expect(usage.get('beta.meta')).toEqual([{
      contributionType: 'customModelMetadata',
      contributionId: 'beta.meta:limits',
      resourceId: 'up_custom_disabled_fetch',
      resourceName: 'Custom Fetch Off',
    }]);

    const usageA = usage.get('acme.meta')!;
    const dropCheck = driver.validateUpdate(
      makeManifest([{ id: 'acme.meta:other', displayName: 'Other' }], 'acme.meta'),
      usageA,
    );
    expect(dropCheck.ok).toBe(false);
    if (!dropCheck.ok) {
      expect(dropCheck.inUse).toEqual(usageA);
    }

    const keepCheck = driver.validateUpdate(
      makeManifest([
        { id: 'acme.meta:pricing', displayName: 'Pricing' },
        { id: 'acme.meta:extra', displayName: 'Extra' },
      ], 'acme.meta'),
      usageA,
    );
    expect(keepCheck.ok).toBe(true);

    const entries = [
      { id: manifestA.id, manifest: manifestA },
      { id: manifestB.id, manifest: manifestB },
    ];
    expect(await driver.resolveMatchingPluginIds(entries, repo, { customModelMetadata: ['beta.meta:limits'] }))
      .toEqual(['beta.meta']);
    expect(await driver.resolveMatchingPluginIds(entries, repo, { upstreams: ['custom'] }))
      .toEqual([]);
    // Unlike inspectUsage, unconstrained leasing skips custom upstreams with modelsFetch.enabled === false.
    expect(await driver.resolveMatchingPluginIds(entries, repo))
      .toEqual(['acme.meta']);
  });
});
