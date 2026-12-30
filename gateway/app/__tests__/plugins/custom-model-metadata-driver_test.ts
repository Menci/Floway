import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { CustomModelMetadataPluginDriver } from '../../src/plugins/custom-model-metadata-driver.ts';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  customModelMetadataRegistry,
  type CustomModelMetadataProvider,
} from '@floway-dev/upstream-custom';

const stubKv = {} as PluginKvStore;
const stubFiles = {} as PluginFileStore;

const makeManifest = (
  providers: Array<{ id: string; displayName: string }>,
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
  readonly registerCustomModelMetadata: (provider: CustomModelMetadataProvider) => void;
}

const runDriverSession = (
  driver: CustomModelMetadataPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  providers: readonly unknown[],
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: Record<string, unknown> = { pluginId, kv: stubKv, files: stubFiles };
  session.attachContext(ctx);
  for (const provider of providers) {
    (ctx as unknown as TestMetaPluginContext).registerCustomModelMetadata(
      provider as CustomModelMetadataProvider,
    );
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
    const manifest = makeManifest([{ id: 'acme.meta:pricing', displayName: 'Acme Pricing' }]);
    const provider: CustomModelMetadataProvider = {
      id: 'acme.meta:pricing',
      displayName: 'Acme Pricing',
      enrichModels: models => models,
    };

    const preflight = runDriverSession(driver, 'acme.meta', manifest, [provider], 'preflight');
    expect(preflight.hasDeclaredContributions).toBe(true);
    expect(preflight.hasActiveContributions).toBe(true);
    expect(preflight.hasErrors).toBe(false);
    expect(preflight.overlayChanged).toBe(false);
    expect(customModelMetadataRegistry.has('acme.meta:pricing')).toBe(false);

    const activated = runDriverSession(driver, 'acme.meta', manifest, [provider], 'activate');
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    const registered = customModelMetadataRegistry.find('acme.meta:pricing');
    expect(registered?.pluginId).toBe('acme.meta');
    expect(registered?.storage.kv).toBe(stubKv);
    expect(registered?.storage.files).toBe(stubFiles);

    expect(driver.deactivate('acme.meta')).toBe(true);
    expect(driver.deactivate('acme.meta')).toBe(false);
    expect(customModelMetadataRegistry.has('acme.meta:pricing')).toBe(false);
  });

  test('rejects missing handlers, undeclared providers, missing registrations, duplicates, and cross-plugin conflicts', () => {
    const manifest = makeManifest([{ id: 'acme.meta:pricing', displayName: 'Acme Pricing' }]);

    const missingHandlers = runDriverSession(
      driver,
      'acme.meta',
      manifest,
      [{ id: 'acme.meta:pricing', displayName: 'No hooks' }],
      'preflight',
    );
    expect(missingHandlers.hasActiveContributions).toBe(false);
    expect(missingHandlers.hasErrors).toBe(true);
    expect(missingHandlers.diagnostics.some(d => d.message.includes('parseRawModel or enrichModels'))).toBe(true);

    const undeclared = runDriverSession(
      driver,
      'acme.meta',
      manifest,
      [{ id: 'acme.meta:other', displayName: 'Other', enrichModels: (m: unknown) => m }],
      'preflight',
    );
    expect(undeclared.hasActiveContributions).toBe(false);
    expect(undeclared.hasErrors).toBe(true);
    expect(undeclared.diagnostics.some(d => d.message.includes('not declared'))).toBe(true);
    expect(undeclared.diagnostics.some(d => d.message.includes('did not register it'))).toBe(true);

    const validProvider: CustomModelMetadataProvider = {
      id: 'acme.meta:pricing',
      displayName: 'Acme Pricing',
      enrichModels: models => models,
    };
    const duplicate = runDriverSession(driver, 'acme.meta', manifest, [validProvider, validProvider], 'preflight');
    expect(duplicate.hasActiveContributions).toBe(true);
    expect(duplicate.hasErrors).toBe(true);
    expect(duplicate.diagnostics.some(d => d.message.includes('duplicate'))).toBe(true);

    // Cross-plugin conflict isolation
    expect(runDriverSession(driver, 'acme.meta', manifest, [validProvider], 'activate').hasActiveContributions).toBe(true);
    const conflicting = runDriverSession(driver, 'other.plugin', manifest, [validProvider], 'activate');
    expect(conflicting.hasActiveContributions).toBe(false);
    expect(conflicting.hasErrors).toBe(true);
    expect(conflicting.diagnostics.some(d => d.message.includes('acme.meta'))).toBe(true);
    expect(customModelMetadataRegistry.getPluginOwner('acme.meta:pricing')).toBe('acme.meta');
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
      id: 'up_other',
      kind: 'copilot',
      name: 'Copilot',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 1,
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
    expect(usage.get('beta.meta')).toEqual([]);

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
    expect(await driver.resolveMatchingPluginIds(entries, repo))
      .toEqual(['acme.meta']);
  });
});
