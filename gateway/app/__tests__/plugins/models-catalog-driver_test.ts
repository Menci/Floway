import { beforeEach, describe, expect, test } from 'vitest';

import { ModelsCatalogPluginDriver } from '../../src/plugins/models-catalog-driver.ts';
import {
  modelsCatalogRegistry,
  type ModelsCatalogFilter,
  type ModelsCatalogFormatter,
} from '@floway-dev/gateway-data-plane';
import { resetModelsCatalogRegistryForTesting } from '@floway-dev/gateway-data-plane/testing';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
  type PluginModelsCatalogContributions,
} from '@floway-dev/gateway-plugins-shared';

const makeManifest = (
  modelsCatalog: PluginModelsCatalogContributions | undefined,
  id = 'acme-plugin',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id,
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: modelsCatalog === undefined ? {} : { modelsCatalog },
  server: { entry: 'server/index.mjs' },
});

const passthroughFilter: ModelsCatalogFilter = models => models;

const makeFormatter = (tag: string): ModelsCatalogFormatter => ({
  match: ctx => ctx.headers.get('x-tag') === tag,
  format: () => Response.json({ tag }),
});

interface ModelsCatalogSetupContext {
  readonly registerModelsFilter: (id: unknown, filter: unknown) => void;
  readonly registerModelsFormatter: (id: unknown, formatter: unknown) => void;
}

const runSession = (
  driver: ModelsCatalogPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  setup: (ctx: ModelsCatalogSetupContext) => void,
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: Record<string, unknown> = { pluginId };
  session.attachContext(ctx);
  setup(ctx as unknown as ModelsCatalogSetupContext);
  return mode === 'activate' ? session.activate() : session.preflight();
};

describe('ModelsCatalogPluginDriver', () => {
  let driver: ModelsCatalogPluginDriver;

  beforeEach(() => {
    resetModelsCatalogRegistryForTesting();
    driver = new ModelsCatalogPluginDriver();
  });

  test('preflights without mutating registry, activates filters and formatters, and tracks overlayChanged across re-activation and deactivation', () => {
    const manifest = makeManifest({
      filters: [{ id: 'acme-plugin:filter-a', order: 10 }],
      formatters: [{ id: 'acme-plugin:fmt-a' }],
    });
    const formatter = makeFormatter('a');
    const setup = (ctx: ModelsCatalogSetupContext) => {
      ctx.registerModelsFilter('acme-plugin:filter-a', passthroughFilter);
      ctx.registerModelsFormatter('acme-plugin:fmt-a', formatter);
    };

    const preflight = runSession(driver, 'acme-plugin', manifest, setup, 'preflight');
    expect(preflight).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    });
    expect(modelsCatalogRegistry.listFilters()).toEqual([]);
    expect(modelsCatalogRegistry.listFormatters()).toEqual([]);

    const activated = runSession(driver, 'acme-plugin', manifest, setup, 'activate');
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    expect(modelsCatalogRegistry.listFilters()).toEqual([
      { id: 'acme-plugin:filter-a', order: 10, filter: passthroughFilter },
    ]);
    expect(modelsCatalogRegistry.listFormatters()).toEqual([
      { id: 'acme-plugin:fmt-a', order: 0, formatter },
    ]);
    expect(modelsCatalogRegistry.getFilterPluginOwner('acme-plugin:filter-a')).toBe('acme-plugin');
    expect(modelsCatalogRegistry.getFormatterPluginOwner('acme-plugin:fmt-a')).toBe('acme-plugin');

    const identicalReactivation = runSession(driver, 'acme-plugin', manifest, setup, 'activate');
    expect(identicalReactivation.overlayChanged).toBe(false);

    expect(driver.deactivate('acme-plugin')).toBe(true);
    expect(driver.deactivate('acme-plugin')).toBe(false);
    expect(modelsCatalogRegistry.listFilters()).toEqual([]);
    expect(modelsCatalogRegistry.listFormatters()).toEqual([]);
    expect(modelsCatalogRegistry.getFilterPluginOwner('acme-plugin:filter-a')).toBeNull();
    expect(modelsCatalogRegistry.getFormatterPluginOwner('acme-plugin:fmt-a')).toBeNull();
  });

  test('sorts filters and formatters across plugins by (order asc, id code-unit asc) and replaces overlays atomically on update', () => {
    const manifestB = makeManifest({
      filters: [
        { id: 'plugin-b:z-late', order: 10 },
        { id: 'plugin-b:a-tie' },
      ],
      formatters: [
        { id: 'plugin-b:fmt-zero' },
        { id: 'plugin-b:fmt-early', order: -5 },
      ],
    }, 'plugin-b');
    const manifestA = makeManifest({
      filters: [
        { id: 'plugin-a:m-tie', order: 0 },
        { id: 'plugin-a:first', order: -1 },
      ],
      formatters: [
        { id: 'plugin-a:fmt-zero', order: 0 },
      ],
    }, 'plugin-a');

    runSession(driver, 'plugin-b', manifestB, ctx => {
      ctx.registerModelsFilter('plugin-b:z-late', passthroughFilter);
      ctx.registerModelsFilter('plugin-b:a-tie', passthroughFilter);
      ctx.registerModelsFormatter('plugin-b:fmt-zero', makeFormatter('b0'));
      ctx.registerModelsFormatter('plugin-b:fmt-early', makeFormatter('b-5'));
    }, 'activate');
    runSession(driver, 'plugin-a', manifestA, ctx => {
      ctx.registerModelsFilter('plugin-a:m-tie', passthroughFilter);
      ctx.registerModelsFilter('plugin-a:first', passthroughFilter);
      ctx.registerModelsFormatter('plugin-a:fmt-zero', makeFormatter('a0'));
    }, 'activate');

    expect(modelsCatalogRegistry.listFilters().map(entry => [entry.id, entry.order])).toEqual([
      ['plugin-a:first', -1],
      ['plugin-a:m-tie', 0],
      ['plugin-b:a-tie', 0],
      ['plugin-b:z-late', 10],
    ]);
    expect(modelsCatalogRegistry.listFormatters().map(entry => [entry.id, entry.order])).toEqual([
      ['plugin-b:fmt-early', -5],
      ['plugin-a:fmt-zero', 0],
      ['plugin-b:fmt-zero', 0],
    ]);

    // Updating plugin-b drops old IDs and applies new order cleanly.
    const updatedManifestB = makeManifest({
      filters: [{ id: 'plugin-b:a-tie', order: -10 }],
    }, 'plugin-b');
    const updated = runSession(driver, 'plugin-b', updatedManifestB, ctx => {
      ctx.registerModelsFilter('plugin-b:a-tie', passthroughFilter);
    }, 'activate');
    expect(updated.overlayChanged).toBe(true);
    expect(modelsCatalogRegistry.getFilterPluginOwner('plugin-b:z-late')).toBeNull();
    expect(modelsCatalogRegistry.getFormatterPluginOwner('plugin-b:fmt-early')).toBeNull();
    expect(modelsCatalogRegistry.listFilters().map(entry => entry.id)).toEqual([
      'plugin-b:a-tie',
      'plugin-a:first',
      'plugin-a:m-tie',
    ]);
  });

  test('rejects undeclared, duplicate, missing, malformed, and conflicting registrations with SETUP_THROW diagnostics', () => {
    const manifest = makeManifest({
      filters: [
        { id: 'acme-plugin:good' },
        { id: 'acme-plugin:missing' },
        { id: 'acme-plugin:bad-fn' },
      ],
      formatters: [
        { id: 'acme-plugin:bad-fmt' },
        { id: 'acme-plugin:missing-fmt' },
      ],
    });

    const partial = runSession(driver, 'acme-plugin', manifest, ctx => {
      ctx.registerModelsFilter('', passthroughFilter);
      ctx.registerModelsFilter('acme-plugin:undeclared', passthroughFilter);
      ctx.registerModelsFilter('acme-plugin:good', passthroughFilter);
      ctx.registerModelsFilter('acme-plugin:good', passthroughFilter);
      ctx.registerModelsFilter('acme-plugin:bad-fn', 'not-a-function');
      ctx.registerModelsFormatter('acme-plugin:undeclared-fmt', makeFormatter('x'));
      ctx.registerModelsFormatter('acme-plugin:bad-fmt', { match: () => true });
    }, 'activate');

    expect(partial.hasDeclaredContributions).toBe(true);
    expect(partial.hasActiveContributions).toBe(true);
    expect(partial.hasErrors).toBe(true);
    expect(partial.diagnostics.every(item => item.code === 'SETUP_THROW')).toBe(true);
    expect(partial.diagnostics.map(item => item.detail)).toEqual(expect.arrayContaining([
      'acme-plugin:undeclared',
      'acme-plugin:good',
      'acme-plugin:bad-fn',
      'acme-plugin:missing',
      'acme-plugin:undeclared-fmt',
      'acme-plugin:bad-fmt',
      'acme-plugin:missing-fmt',
    ]));
    expect(modelsCatalogRegistry.listFilters().map(entry => entry.id)).toEqual(['acme-plugin:good']);
    expect(modelsCatalogRegistry.listFormatters()).toEqual([]);

    // Another plugin attempting to register an ID owned by acme-plugin is isolated.
    const conflictManifest = makeManifest({ filters: [{ id: 'acme-plugin:good' }] }, 'conflict-plugin');
    const conflictFilter: ModelsCatalogFilter = models => models.slice(0, 1);
    const conflict = runSession(driver, 'conflict-plugin', conflictManifest, ctx => {
      ctx.registerModelsFilter('acme-plugin:good', conflictFilter);
    }, 'activate');
    expect(conflict.hasActiveContributions).toBe(false);
    expect(conflict.hasErrors).toBe(true);
    expect(conflict.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
      detail: 'acme-plugin',
    }));
    expect(modelsCatalogRegistry.getFilterPluginOwner('acme-plugin:good')).toBe('acme-plugin');
    expect(modelsCatalogRegistry.listFilters()[0]?.filter).toBe(passthroughFilter);
  });

  test('matches lazy lease requirements accurately and reports no persistent usage locks', async () => {
    const records = [
      { id: 'upstream-only', manifest: { ...makeManifest(undefined, 'upstream-only'), contributions: { upstreams: [{ kind: 'upstream-only:u', displayName: 'U' }] } } },
      { id: 'empty-catalog', manifest: makeManifest({ filters: [], formatters: [] }, 'empty-catalog') },
      { id: 'filter-plugin', manifest: makeManifest({ filters: [{ id: 'filter-plugin:hide' }] }, 'filter-plugin') },
      { id: 'formatter-plugin', manifest: makeManifest({ formatters: [{ id: 'formatter-plugin:custom' }] }, 'formatter-plugin') },
    ];

    expect(await driver.resolveMatchingPluginIds(records, {}, { modelsCatalog: ['*'] })).toEqual([
      'filter-plugin',
      'formatter-plugin',
    ]);
    expect(await driver.resolveMatchingPluginIds(records, {}, { modelsCatalog: ['formatter-plugin:custom'] })).toEqual([
      'formatter-plugin',
    ]);
    expect(await driver.resolveMatchingPluginIds(records, {}, { upstreams: ['upstream-only:u'] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(records, {}, undefined)).toEqual([
      'filter-plugin',
      'formatter-plugin',
    ]);

    expect((await driver.inspectUsage()).size).toBe(0);
    expect(driver.validateUpdate()).toEqual({ ok: true });
  });
});
