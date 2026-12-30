import { beforeEach, describe, expect, test } from 'vitest';

import { ModelsCatalogPluginDriver } from '../../src/plugins/models-catalog-driver.ts';
import type {
  ModelsCatalogFormatter,
  ModelsCatalogTransform,
} from '@floway-dev/gateway-data-plane';
import {
  listModelsCatalogFormattersForTesting,
  listModelsCatalogTransformsForTesting,
  resetModelsCatalogRegistryForTesting,
} from '@floway-dev/gateway-data-plane/testing';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
  type PluginModelsCatalogContributions,
  type PluginServerContext,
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

const passthroughTransform: ModelsCatalogTransform = entries => entries;

const makeFormatter = (tag: string): ModelsCatalogFormatter => ({
  match: ctx => ctx.headers.get('x-tag') === tag,
  format: () => Response.json({ tag }),
});

interface ModelsCatalogSetupContext extends PluginServerContext {
  readonly registerModelsTransform: (id: unknown, transform: unknown) => void;
  readonly registerModelsFormatter: (id: unknown, formatter: unknown) => void;
}

const makePluginContext = (pluginId: string): PluginServerContext => ({
  pluginId,
  kv: { label: `kv:${pluginId}` } as unknown as PluginKvStore,
  files: { label: `files:${pluginId}` } as unknown as PluginFileStore,
});

const runSession = (
  driver: ModelsCatalogPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  setup: (ctx: ModelsCatalogSetupContext) => void,
  mode: 'preflight' | 'activate',
  pluginContext: PluginServerContext = makePluginContext(pluginId),
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: PluginServerContext & Record<string, unknown> = {
    pluginId: pluginContext.pluginId,
    kv: pluginContext.kv,
    files: pluginContext.files,
  };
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

  test('preflights without mutating registry, activates transforms and formatters with bound pluginContext, and reports deactivation changes', () => {
    const manifest = makeManifest({
      transforms: [{ id: 'acme-plugin:transform-a', order: 10 }],
      formatters: [{ id: 'acme-plugin:fmt-a' }],
    });
    const formatter = makeFormatter('a');
    const pluginContext = makePluginContext('acme-plugin');
    const setup = (ctx: ModelsCatalogSetupContext) => {
      ctx.registerModelsTransform('acme-plugin:transform-a', passthroughTransform);
      ctx.registerModelsFormatter('acme-plugin:fmt-a', formatter);
    };

    const preflight = runSession(driver, 'acme-plugin', manifest, setup, 'preflight', pluginContext);
    expect(preflight).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    });
    expect(listModelsCatalogTransformsForTesting()).toEqual([]);
    expect(listModelsCatalogFormattersForTesting()).toEqual([]);

    const activated = runSession(driver, 'acme-plugin', manifest, setup, 'activate', pluginContext);
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    expect(listModelsCatalogTransformsForTesting()).toEqual([
      { id: 'acme-plugin:transform-a', order: 10, transform: passthroughTransform, pluginContext },
    ]);
    expect(listModelsCatalogFormattersForTesting()).toEqual([
      { id: 'acme-plugin:fmt-a', order: 0, formatter, pluginContext },
    ]);
    expect(listModelsCatalogTransformsForTesting()[0]?.pluginContext.kv).toBe(pluginContext.kv);
    expect(listModelsCatalogFormattersForTesting()[0]?.pluginContext.files).toBe(pluginContext.files);

    expect(driver.deactivate('acme-plugin')).toBe(true);
    expect(driver.deactivate('acme-plugin')).toBe(false);
    expect(listModelsCatalogTransformsForTesting()).toEqual([]);
    expect(listModelsCatalogFormattersForTesting()).toEqual([]);
  });

  test('throws when activate() is called without attachContext()', () => {
    const manifest = makeManifest({ transforms: [{ id: 'acme-plugin:t' }] });
    const session = driver.createSetupSession('acme-plugin', manifest);
    expect(() => session.activate()).toThrow();
  });

  test('sorts transforms and formatters across plugins by (order asc, id code-unit asc) and replaces overlays atomically on update', () => {
    const manifestB = makeManifest({
      transforms: [
        { id: 'plugin-b:z-late', order: 10 },
        { id: 'plugin-b:a-tie' },
      ],
      formatters: [
        { id: 'plugin-b:fmt-zero' },
        { id: 'plugin-b:fmt-early', order: -5 },
      ],
    }, 'plugin-b');
    const manifestA = makeManifest({
      transforms: [
        { id: 'plugin-a:m-tie', order: 0 },
        { id: 'plugin-a:first', order: -1 },
      ],
      formatters: [
        { id: 'plugin-a:fmt-zero', order: 0 },
      ],
    }, 'plugin-a');

    runSession(driver, 'plugin-b', manifestB, ctx => {
      ctx.registerModelsTransform('plugin-b:z-late', passthroughTransform);
      ctx.registerModelsTransform('plugin-b:a-tie', passthroughTransform);
      ctx.registerModelsFormatter('plugin-b:fmt-zero', makeFormatter('b0'));
      ctx.registerModelsFormatter('plugin-b:fmt-early', makeFormatter('b-5'));
    }, 'activate');
    runSession(driver, 'plugin-a', manifestA, ctx => {
      ctx.registerModelsTransform('plugin-a:m-tie', passthroughTransform);
      ctx.registerModelsTransform('plugin-a:first', passthroughTransform);
      ctx.registerModelsFormatter('plugin-a:fmt-zero', makeFormatter('a0'));
    }, 'activate');

    expect(listModelsCatalogTransformsForTesting().map(entry => [entry.id, entry.order])).toEqual([
      ['plugin-a:first', -1],
      ['plugin-a:m-tie', 0],
      ['plugin-b:a-tie', 0],
      ['plugin-b:z-late', 10],
    ]);
    expect(listModelsCatalogFormattersForTesting().map(entry => [entry.id, entry.order])).toEqual([
      ['plugin-b:fmt-early', -5],
      ['plugin-a:fmt-zero', 0],
      ['plugin-b:fmt-zero', 0],
    ]);

    const updatedManifestB = makeManifest({
      transforms: [{ id: 'plugin-b:a-tie', order: -10 }],
    }, 'plugin-b');
    const updated = runSession(driver, 'plugin-b', updatedManifestB, ctx => {
      ctx.registerModelsTransform('plugin-b:a-tie', passthroughTransform);
    }, 'activate');
    expect(updated.overlayChanged).toBe(true);
    expect(listModelsCatalogTransformsForTesting().map(entry => entry.id)).toEqual([
      'plugin-b:a-tie',
      'plugin-a:first',
      'plugin-a:m-tie',
    ]);
    expect(listModelsCatalogFormattersForTesting().map(entry => entry.id)).toEqual([
      'plugin-a:fmt-zero',
    ]);
  });

  test('rejects undeclared, duplicate, missing, and malformed registrations with SETUP_THROW diagnostics', () => {
    const manifest = makeManifest({
      transforms: [
        { id: 'acme-plugin:good' },
        { id: 'acme-plugin:missing' },
        { id: 'acme-plugin:bad-fn' },
      ],
      formatters: [
        { id: 'acme-plugin:bad-fmt' },
      ],
    });

    const partial = runSession(driver, 'acme-plugin', manifest, ctx => {
      ctx.registerModelsTransform('', passthroughTransform);
      ctx.registerModelsTransform('acme-plugin:undeclared', passthroughTransform);
      ctx.registerModelsTransform('acme-plugin:good', passthroughTransform);
      ctx.registerModelsTransform('acme-plugin:good', passthroughTransform);
      ctx.registerModelsTransform('acme-plugin:bad-fn', 'not-a-function');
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
      'acme-plugin:bad-fmt',
    ]));
    expect(listModelsCatalogTransformsForTesting().map(entry => entry.id)).toEqual(['acme-plugin:good']);
    expect(listModelsCatalogFormattersForTesting()).toEqual([]);
  });

  test('matches lazy lease requirements accurately', async () => {
    const records = [
      { id: 'upstream-only', manifest: { ...makeManifest(undefined, 'upstream-only'), contributions: { upstreams: [{ kind: 'upstream-only:u', displayName: 'U' }] } } },
      { id: 'transform-plugin', manifest: makeManifest({ transforms: [{ id: 'transform-plugin:hide' }] }, 'transform-plugin') },
      { id: 'formatter-plugin', manifest: makeManifest({ formatters: [{ id: 'formatter-plugin:custom' }] }, 'formatter-plugin') },
    ];

    expect(await driver.resolveMatchingPluginIds(records, {}, { modelsCatalog: ['*'] })).toEqual([
      'transform-plugin',
      'formatter-plugin',
    ]);
    await expect(
      driver.resolveMatchingPluginIds(records, {}, { modelsCatalog: ['formatter-plugin:custom'] }),
    ).rejects.toThrow();
    expect(await driver.resolveMatchingPluginIds(records, {}, { upstreams: ['upstream-only:u'] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(records, {}, undefined)).toEqual([
      'transform-plugin',
      'formatter-plugin',
    ]);
  });
});
