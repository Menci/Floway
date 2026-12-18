import { Hono } from 'hono';
import { beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';

import { UpstreamExtensionPointDriver } from '../src/upstream-driver.ts';
import { resetCompiledDataPlaneForTesting } from '@floway-dev/gateway-data-plane/testing';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { compose, defineSpace, defineStep, defineTerminal, required } from '@floway-dev/pipeline';
import {
  upstreamRegistry,
  type UpstreamPipelineMap,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  createMockHttpPipelines,
  createMockUpstreamRegistration,
  installMockUpstreamRegistrations,
} from '@floway-dev/upstream/testing';
import {
  createUpstreamControlPlaneRegistry,
  defineUpstreamControlPlaneRegistration,
  type AnyUpstreamControlPlaneRegistration,
  type BlueprintUpstreamRecordBase,
  type DashboardUpstreamRecordBase,
  type SerializedUpstreamRecordBase,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { createMockControlPlaneRegistrations } from '@floway-dev/upstream-control-plane/testing';

const makeManifest = (upstreams: Array<{ kind: string; displayName: string }>): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id: 'acme-plugin',
  name: 'Acme Plugin',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { upstreams },
  server: { entry: 'server/index.mjs' },
});

const brokenTestSpace = defineSpace<
  { readonly missingSlot: string },
  { readonly response: string }
>();

const makeBrokenPipeline = () =>
  compose({
    name: 'acme:broken-pipeline',
    spaces: [brokenTestSpace],
    request: {},
    response: { response: required },
    stages: [
      defineStep({
        name: 'acme:broken-stage',
        request: {
          needs: {
            missingSlot: required<string>(),
          },
        },
        execute: async (req, scope) => await scope.next(req),
      }),
      defineTerminal({
        name: 'acme:broken-terminal',
        response: {
          response: required<string>(),
        },
        execute: () => Promise.resolve({ response: 'never' }),
      }),
    ],
  });

const makePluginRegistration = (options: {
  readonly kind: string;
  readonly pipelines?: UpstreamPipelineMap;
  readonly throwOnBlueprint?: boolean;
  readonly throwOnCreateRoutes?: boolean;
  readonly withRoute?: boolean;
}): AnyUpstreamControlPlaneRegistration => {
  type RecordShape = DashboardUpstreamRecordBase & { kind: string; config: { baseUrl: string }; state: null };
  const runtime = createMockUpstreamRegistration({
    kind: options.kind,
    catalogMode: 'remote',
    ...(options.pipelines !== undefined ? { pipelines: options.pipelines } : {}),
  });

  return defineUpstreamControlPlaneRegistration<RecordShape>()({
    kind: options.kind,
    runtime,
    createBodyFields: {
      config: z.object({ baseUrl: z.string().min(1) }),
    },
    normalizeConfig: (record: UpstreamRecord) => record.config,
    serializeRedacted: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => ({
      ...base,
      kind: options.kind,
      config: { baseUrl: String((record.config as { baseUrl?: unknown })?.baseUrl ?? '') },
      state: null,
    }),
    serializeFull: (base: SerializedUpstreamRecordBase, record: UpstreamRecord) => ({
      ...base,
      kind: options.kind,
      config: { baseUrl: String((record.config as { baseUrl?: unknown })?.baseUrl ?? '') },
      state: null,
    }),
    serializeBlueprint: (base: BlueprintUpstreamRecordBase) => {
      if (options.throwOnBlueprint) throw new Error('blueprint exploded');
      return {
        ...base,
        kind: options.kind,
        config: { baseUrl: 'https://acme.example.com' },
        state: null,
      };
    },
    ...(options.throwOnCreateRoutes
      ? {
          createRoutes: () => {
            throw new Error('routes init exploded');
          },
        }
      : options.withRoute
        ? {
            createRoutes: () => new Hono<{ Variables: AuthVars }>().get('/status', c => c.json({ ok: true })),
          }
        : {}),
  });
};

describe('UpstreamExtensionPointDriver', () => {
  let cpRegistry: UpstreamControlPlaneRegistry;
  let driver: UpstreamExtensionPointDriver;

  beforeEach(() => {
    const builtins = createMockControlPlaneRegistrations();
    installMockUpstreamRegistrations(builtins.map(r => r.runtime));
    cpRegistry = createUpstreamControlPlaneRegistry(builtins);
    resetCompiledDataPlaneForTesting();
    driver = new UpstreamExtensionPointDriver(cpRegistry);
  });

  test('activates a new plugin upstream kind, rebuilds data-plane, and cleans up on deactivate', () => {
    const reg = makePluginRegistration({ kind: 'acme', withRoute: true });
    const manifest = makeManifest([{ kind: 'acme', displayName: 'Acme' }]);

    const result = driver.activatePlugin({
      pluginId: 'acme-plugin',
      manifest,
      contributions: { upstreams: [reg] },
    });

    expect(result.activeCount).toBe(1);
    expect(result.overridesBuiltins).toEqual([]);
    expect(result.brokenContributions).toEqual([]);
    expect(result.diagnostics).toEqual([]);
    expect(upstreamRegistry.has('acme')).toBe(true);
    expect(upstreamRegistry.getPluginOwner('acme')).toBe('acme-plugin');
    expect(cpRegistry.has('acme')).toBe(true);
    expect(cpRegistry.getPluginOwner('acme')).toBe('acme-plugin');

    driver.deactivatePlugin('acme-plugin');
    expect(upstreamRegistry.has('acme')).toBe(false);
    expect(cpRegistry.has('acme')).toBe(false);
  });

  test('allows overriding a built-in upstream kind and falls back cleanly on deactivation', async () => {
    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_custom_1',
      kind: 'custom',
      name: 'Existing Custom',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 180,
      config: { baseUrl: 'https://custom.example.com' },
      state: null,
    });

    const originalBuiltin = upstreamRegistry.get('custom');
    const overrideReg = makePluginRegistration({ kind: 'custom' });
    const manifest = makeManifest([{ kind: 'custom', displayName: 'Custom Override' }]);

    const result = driver.activatePlugin({
      pluginId: 'custom-override-plugin',
      manifest,
      contributions: { upstreams: [overrideReg] },
    });

    expect(result.activeCount).toBe(1);
    expect(result.overridesBuiltins).toEqual(['custom']);
    expect(upstreamRegistry.get('custom')).not.toBe(originalBuiltin);
    expect(upstreamRegistry.getPluginOwner('custom')).toBe('custom-override-plugin');

    // Built-in kinds are exempt from inUse blocking because uninstall restores the built-in.
    expect(await driver.inspectUsage(manifest, repo)).toEqual([]);

    driver.deactivatePlugin('custom-override-plugin');
    expect(upstreamRegistry.get('custom')).toBe(originalBuiltin);
    expect(upstreamRegistry.getPluginOwner('custom')).toBeNull();
  });

  test('isolates per-ProtocolOp compile failures, keeping healthy ops active and rejecting all-broken upstreams', () => {
    const validPipelines = createMockHttpPipelines('acme-partial');
    const partialReg = makePluginRegistration({
      kind: 'acme-partial',
      pipelines: {
        openaiChatCompletions: validPipelines.openaiChatCompletions!,
        openaiEmbeddings: makeBrokenPipeline() as unknown as NonNullable<UpstreamPipelineMap['openaiEmbeddings']>,
      },
    });
    const partialManifest = makeManifest([{ kind: 'acme-partial', displayName: 'Acme Partial' }]);

    const partialResult = driver.activatePlugin({
      pluginId: 'acme-partial-plugin',
      manifest: partialManifest,
      contributions: { upstreams: [partialReg] },
    });

    expect(partialResult.activeCount).toBe(1);
    expect(partialResult.diagnostics.some(d => d.code === 'PIPELINE_COMPILE_FAILED')).toBe(true);
    expect(partialResult.brokenContributions).toHaveLength(1);
    expect(partialResult.brokenContributions[0]!.upstreamKind).toBe('acme-partial');
    const installed = upstreamRegistry.get('acme-partial');
    expect(installed.pipelines.openaiChatCompletions).toBeDefined();
    expect(installed.pipelines.openaiEmbeddings).toBeUndefined();

    const totalBrokenReg = makePluginRegistration({
      kind: 'acme-broken',
      pipelines: {
        openaiChatCompletions: makeBrokenPipeline() as unknown as NonNullable<UpstreamPipelineMap['openaiChatCompletions']>,
      },
    });
    const brokenManifest = makeManifest([{ kind: 'acme-broken', displayName: 'Acme Broken' }]);

    const brokenResult = driver.activatePlugin({
      pluginId: 'acme-broken-plugin',
      manifest: brokenManifest,
      contributions: { upstreams: [totalBrokenReg] },
    });

    expect(brokenResult.activeCount).toBe(0);
    expect(brokenResult.diagnostics.some(d => d.code === 'PIPELINE_COMPILE_FAILED')).toBe(true);
    expect(brokenResult.brokenContributions).toHaveLength(1);
    expect(upstreamRegistry.has('acme-broken')).toBe(false);
    expect(cpRegistry.has('acme-broken')).toBe(false);
  });

  test('omits throwing createRoutes with CONTROL_PLANE_ROUTES_FAILED while keeping pipelines active', () => {
    const reg = makePluginRegistration({ kind: 'acme-routes', throwOnCreateRoutes: true });
    const manifest = makeManifest([{ kind: 'acme-routes', displayName: 'Acme Routes' }]);

    const result = driver.activatePlugin({
      pluginId: 'acme-routes-plugin',
      manifest,
      contributions: { upstreams: [reg] },
    });

    expect(result.activeCount).toBe(1);
    expect(result.diagnostics.some(d => d.code === 'CONTROL_PLANE_ROUTES_FAILED')).toBe(true);
    expect(result.brokenContributions).toHaveLength(1);
    expect(upstreamRegistry.has('acme-routes')).toBe(true);
    expect(cpRegistry.get('acme-routes').createRoutes).toBeUndefined();
  });

  test('rejects cross-plugin kind conflicts and reports inUse / validateUpgrade accurately', async () => {
    const manifestA = makeManifest([{ kind: 'acme', displayName: 'Acme A' }]);
    const regA = makePluginRegistration({ kind: 'acme' });
    const first = driver.activatePlugin({
      pluginId: 'plugin-a',
      manifest: manifestA,
      contributions: { upstreams: [regA] },
    });
    expect(first.activeCount).toBe(1);

    const regB = makePluginRegistration({ kind: 'acme' });
    const conflict = driver.activatePlugin({
      pluginId: 'plugin-b',
      manifest: manifestA,
      contributions: { upstreams: [regB] },
    });
    expect(conflict.activeCount).toBe(0);
    expect(conflict.diagnostics.some(d => d.code === 'SETUP_THROW' && d.message.includes('plugin-a'))).toBe(true);

    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_acme_1',
      kind: 'acme',
      name: 'Acme Prod',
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
      config: { baseUrl: 'https://acme.example.com' },
      state: null,
    });

    const usage = await driver.inspectUsage(manifestA, repo);
    expect(usage).toEqual([{
      kind: 'upstream',
      upstreamId: 'up_acme_1',
      upstreamName: 'Acme Prod',
      upstreamKind: 'acme',
    }]);

    const dropCheck = driver.validateUpgrade(manifestA, makeManifest([{ kind: 'other', displayName: 'Other' }]), usage);
    expect(dropCheck.ok).toBe(false);
    if (!dropCheck.ok) {
      expect(dropCheck.inUse).toEqual(usage);
    }

    const keepCheck = driver.validateUpgrade(
      manifestA,
      makeManifest([{ kind: 'acme', displayName: 'Acme' }, { kind: 'other', displayName: 'Other' }]),
      usage,
    );
    expect(keepCheck.ok).toBe(true);
  });
});
