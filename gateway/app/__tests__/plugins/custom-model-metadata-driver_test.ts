import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { CustomModelMetadataPluginDriver } from '../../src/plugins/custom-model-metadata-driver.ts';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { customModelMetadataRegistry } from '@floway-dev/upstream-custom';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

const stubKv = {} as PluginKvStore;
const stubFiles = {} as PluginFileStore;

const makeManifest = (
  declared: boolean,
  pluginId = 'acme.meta',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: pluginId,
  name: 'Acme Metadata',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: declared ? { customModelMetadata: {} } : {},
  server: { entry: 'server/index.mjs' },
});

interface TestMetaPluginContext {
  readonly registerCustomModelMetadata: (enricher: unknown) => void;
}

const runDriverSession = (
  driver: CustomModelMetadataPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly unknown[],
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: PluginServerContext & Record<string, unknown> = { pluginId, kv: stubKv, files: stubFiles };
  session.attachContext(ctx);
  for (const enricher of registrations) {
    (ctx as unknown as TestMetaPluginContext).registerCustomModelMetadata(enricher);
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

  test('preflights without mutating registry, activates with scoped storage, and deactivates cleanly', () => {
    const manifest = makeManifest(true);
    const enricher: CustomModelMetadataEnricher = entries => entries.map(entry => entry.model);

    const preflight = runDriverSession(driver, 'acme.meta', manifest, [enricher], 'preflight');
    expect(preflight.hasDeclaredContributions).toBe(true);
    expect(preflight.hasActiveContributions).toBe(true);
    expect(preflight.hasErrors).toBe(false);
    expect(preflight.overlayChanged).toBe(false);
    expect(customModelMetadataRegistry.find('acme.meta')).toBeUndefined();

    const activated = runDriverSession(driver, 'acme.meta', manifest, [enricher], 'activate');
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    const registered = customModelMetadataRegistry.find('acme.meta');
    expect(registered?.pluginId).toBe('acme.meta');
    expect(registered?.enricher).toBe(enricher);
    expect(registered?.storage.kv).toBe(stubKv);
    expect(registered?.storage.files).toBe(stubFiles);

    expect(driver.deactivate('acme.meta')).toBe(true);
    expect(driver.deactivate('acme.meta')).toBe(false);
    expect(customModelMetadataRegistry.find('acme.meta')).toBeUndefined();
  });

  test('rejects non-function enrichers, undeclared registrations, missing registrations, and duplicates', () => {
    const declaredManifest = makeManifest(true);
    const undeclaredManifest = makeManifest(false);
    const identity: CustomModelMetadataEnricher = entries => entries.map(entry => entry.model);

    const nonFunction = runDriverSession(
      driver,
      'acme.meta',
      declaredManifest,
      ['not-a-function'],
      'preflight',
    );
    expect(nonFunction.hasActiveContributions).toBe(false);
    expect(nonFunction.hasErrors).toBe(true);
    expect(nonFunction.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta')).toBe(true);

    const missing = runDriverSession(
      driver,
      'acme.meta',
      declaredManifest,
      [],
      'preflight',
    );
    expect(missing.hasDeclaredContributions).toBe(true);
    expect(missing.hasActiveContributions).toBe(false);
    expect(missing.hasErrors).toBe(true);
    expect(missing.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta')).toBe(true);

    const undeclared = runDriverSession(
      driver,
      'acme.meta',
      undeclaredManifest,
      [identity],
      'preflight',
    );
    expect(undeclared.hasDeclaredContributions).toBe(false);
    expect(undeclared.hasActiveContributions).toBe(false);
    expect(undeclared.hasErrors).toBe(true);
    expect(undeclared.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta')).toBe(true);

    const duplicate = runDriverSession(
      driver,
      'acme.meta',
      declaredManifest,
      [identity, identity],
      'preflight',
    );
    expect(duplicate.hasActiveContributions).toBe(true);
    expect(duplicate.hasErrors).toBe(true);
    expect(duplicate.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme.meta')).toBe(true);
  });

  test('inspects usage across custom upstreams, blocks dropping contribution on update, and resolves lazy lease matches', async () => {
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
        metadataProviders: ['acme.meta'],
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
        metadataProviders: ['beta.meta'],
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
      config: { metadataProviders: ['acme.meta'] },
      state: null,
    });

    const manifestA = makeManifest(true, 'acme.meta');
    const manifestB = makeManifest(true, 'beta.meta');

    const listSpy = vi.spyOn(repo.upstreams, 'list');
    const usage = await driver.inspectUsage(new Map([
      [manifestA.id, manifestA],
      [manifestB.id, manifestB],
    ]), repo);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(usage.get('acme.meta')).toEqual([{
      contributionType: 'customModelMetadata',
      contributionId: 'acme.meta',
      resourceId: 'up_custom_1',
      resourceName: 'Custom Alpha',
    }]);
    expect(usage.get('beta.meta')).toEqual([{
      contributionType: 'customModelMetadata',
      contributionId: 'beta.meta',
      resourceId: 'up_custom_disabled_fetch',
      resourceName: 'Custom Fetch Off',
    }]);

    const usageA = usage.get('acme.meta')!;
    const dropCheck = driver.validateUpdate(makeManifest(false, 'acme.meta'), usageA);
    expect(dropCheck.ok).toBe(false);
    if (!dropCheck.ok) {
      expect(dropCheck.inUse).toEqual(usageA);
    }

    const keepCheck = driver.validateUpdate(makeManifest(true, 'acme.meta'), usageA);
    expect(keepCheck.ok).toBe(true);

    const entries = [
      { id: manifestA.id, manifest: manifestA },
      { id: manifestB.id, manifest: manifestB },
    ];
    expect(await driver.resolveMatchingPluginIds(entries, repo, { customModelMetadata: ['beta.meta'] }))
      .toEqual(['beta.meta']);
    expect(await driver.resolveMatchingPluginIds(entries, repo, { upstreams: ['custom'] }))
      .toEqual([]);
    // Unlike inspectUsage, unconstrained leasing skips custom upstreams with modelsFetch.enabled === false.
    expect(await driver.resolveMatchingPluginIds(entries, repo))
      .toEqual(['acme.meta']);
  });
});
