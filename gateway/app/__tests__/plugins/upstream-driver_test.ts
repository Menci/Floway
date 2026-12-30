import { Hono } from 'hono';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { UpstreamPluginDriver } from '../../src/plugins/upstream-driver.ts';
import {
  getCompiledHttpRoute,
  getDataPlaneCompileStatsForTesting,
  resetCompiledDataPlaneForTesting,
  resetDataPlaneCompileStatsForTesting,
} from '@floway-dev/gateway-data-plane/testing';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import { compile, compose, defineSpace, defineStep, defineTerminal, optional, required } from '@floway-dev/pipeline';
import {
  OPERATION_RESPONSE,
  operationOk,
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamRegistry,
  upstreamSpace,
  type OperationResponse,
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

const makeManifest = (
  upstreams: Array<{ kind: string; displayName: string; overridesBuiltin?: boolean }>,
  id = 'acme-plugin',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id,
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
    serializeBlueprint: (base: BlueprintUpstreamRecordBase) => ({
      ...base,
      kind: options.kind,
      config: { baseUrl: 'https://acme.example.com' },
      state: null,
    }),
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

interface TestUpstreamPluginContext {
  readonly registerUpstream: (registration: AnyUpstreamControlPlaneRegistration) => void;
}

const makeTestServerContext = (pluginId: string): PluginServerContext & Record<string, unknown> => ({
  pluginId,
  kv: {} as PluginKvStore,
  files: {} as PluginFileStore,
});

const runDriverSession = (
  driver: UpstreamPluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly unknown[],
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx = makeTestServerContext(pluginId);
  session.attachContext(ctx);
  for (const reg of registrations) {
    (ctx as unknown as TestUpstreamPluginContext).registerUpstream(reg as AnyUpstreamControlPlaneRegistration);
  }
  return mode === 'activate' ? session.activate() : session.preflight();
};

describe('UpstreamPluginDriver', () => {
  let cpRegistry: UpstreamControlPlaneRegistry;
  let driver: UpstreamPluginDriver;

  beforeEach(() => {
    const builtins = createMockControlPlaneRegistrations();
    installMockUpstreamRegistrations(builtins.map(r => r.runtime));
    resetCompiledDataPlaneForTesting();
    cpRegistry = createUpstreamControlPlaneRegistry(builtins);
    driver = new UpstreamPluginDriver(cpRegistry);
  });

  test('preflights without mutating registries, activates a new plugin upstream kind, recompiles only affected ops, and reports overlayChanged accurately on deactivate', () => {
    const reg = makePluginRegistration({ kind: 'acme-plugin:acme', withRoute: true });
    const manifest = makeManifest([{ kind: 'acme-plugin:acme', displayName: 'Acme' }]);
    const chatBefore = getCompiledHttpRoute('openaiChatCompletions');
    const rerankBefore = getCompiledHttpRoute('cohereV1Rerank');

    const preflight = runDriverSession(driver, 'acme-plugin', manifest, [reg], 'preflight');
    expect(preflight.hasDeclaredContributions).toBe(true);
    expect(preflight.hasActiveContributions).toBe(true);
    expect(preflight.hasErrors).toBe(false);
    expect(preflight.overlayChanged).toBe(false);
    expect(preflight.diagnostics).toEqual([]);
    expect(upstreamRegistry.has('acme-plugin:acme')).toBe(false);
    expect(cpRegistry.has('acme-plugin:acme')).toBe(false);
    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(chatBefore);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);

    const result = runDriverSession(driver, 'acme-plugin', manifest, [reg], 'activate');
    expect(result.hasActiveContributions).toBe(true);
    expect(result.hasErrors).toBe(false);
    expect(result.overlayChanged).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(upstreamRegistry.has('acme-plugin:acme')).toBe(true);
    expect(upstreamRegistry.getPluginOwner('acme-plugin:acme')).toBe('acme-plugin');
    expect(cpRegistry.has('acme-plugin:acme')).toBe(true);
    expect(cpRegistry.getPluginOwner('acme-plugin:acme')).toBe('acme-plugin');

    driver.commitChanges();
    resetDataPlaneCompileStatsForTesting();
    const chatAfter = getCompiledHttpRoute('openaiChatCompletions');
    expect(chatAfter).not.toBe(chatBefore);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(1);

    expect(driver.deactivate('acme-plugin')).toBe(true);
    expect(driver.deactivate('acme-plugin')).toBe(false);
    expect(upstreamRegistry.has('acme-plugin:acme')).toBe(false);
    expect(cpRegistry.has('acme-plugin:acme')).toBe(false);

    const chatStable = getCompiledHttpRoute('openaiChatCompletions');
    const rerankOnlyReg = makePluginRegistration({
      kind: 'rerank-plugin:rerank',
      pipelines: { rerank: createMockHttpPipelines('rerank-plugin').rerank! },
    });
    const rerankOnlyManifest = makeManifest(
      [{ kind: 'rerank-plugin:rerank', displayName: 'Rerank Only' }],
      'rerank-plugin',
    );
    const rerankActivated = runDriverSession(driver, 'rerank-plugin', rerankOnlyManifest, [rerankOnlyReg], 'activate');
    expect(rerankActivated.hasActiveContributions).toBe(true);
    expect(rerankActivated.hasErrors).toBe(false);

    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(chatStable);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);
    expect(getCompiledHttpRoute('cohereV1Rerank')).not.toBe(rerankBefore);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(1);
    expect(driver.deactivate('rerank-plugin')).toBe(true);
  });

  test('validates catalogMode, createBodyFields schema constructibility, duplicate kinds, and data-plane edge compatibility', () => {
    const badCatalogModeReg = makePluginRegistration({ kind: 'acme-plugin:acme' });
    (badCatalogModeReg.runtime as { catalogMode: string }).catalogMode = 'bogus-mode';
    const badCatalogResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ kind: 'acme-plugin:acme', displayName: 'Acme' }]),
      [badCatalogModeReg],
      'preflight',
    );
    expect(badCatalogResult.hasActiveContributions).toBe(false);
    expect(badCatalogResult.hasErrors).toBe(true);

    const badFieldsReg = {
      ...makePluginRegistration({ kind: 'acme-plugin:acme' }),
      createBodyFields: { config: 'not-a-zod-schema' },
    };
    const badFieldsResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ kind: 'acme-plugin:acme', displayName: 'Acme' }]),
      [badFieldsReg],
      'preflight',
    );
    expect(badFieldsResult.hasActiveContributions).toBe(false);
    expect(badFieldsResult.hasErrors).toBe(true);

    const reg = makePluginRegistration({ kind: 'acme-plugin:acme' });
    const dupResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ kind: 'acme-plugin:acme', displayName: 'Acme' }]),
      [reg, reg],
      'preflight',
    );
    expect(dupResult.hasActiveContributions).toBe(true);
    expect(dupResult.hasErrors).toBe(true);
    expect(dupResult.diagnostics.some(d => d.code === 'SETUP_THROW' && d.detail === 'acme-plugin:acme')).toBe(true);

    const extraSlotSpace = defineSpace<{ readonly nonexistentGatewaySlot: string }, Record<never, never>>();
    const edgeMismatchPipeline = compose({
      name: 'acme:edge-mismatch-embeddings',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings, extraSlotSpace],
      request: { ...UPSTREAM_REQUEST, nonexistentGatewaySlot: required },
      response: OPERATION_RESPONSE,
      stages: [defineTerminal({
        name: 'acme:edge-mismatch-terminal',
        request: { nonexistentGatewaySlot: required<string>() },
        response: {
          response: required<OperationResponse<'openaiEmbeddings'>['response']>(),
          'outbound.dialStartedAt': optional<number>(),
        },
        execute: () => Promise.resolve({
          response: operationOk({ status: 200, headers: [] }, { object: 'list', data: [], model: 'm' }),
        }),
      })],
    });
    expect(() => compile(edgeMismatchPipeline)).not.toThrow();

    const validPipelines = createMockHttpPipelines('acme-edge-plugin:acme-edge');
    const edgeReg = makePluginRegistration({
      kind: 'acme-edge-plugin:acme-edge',
      pipelines: {
        openaiChatCompletions: validPipelines.openaiChatCompletions!,
        openaiEmbeddings: edgeMismatchPipeline as unknown as NonNullable<UpstreamPipelineMap['openaiEmbeddings']>,
      },
    });
    const edgeResult = runDriverSession(
      driver,
      'acme-edge-plugin',
      makeManifest([{ kind: 'acme-edge-plugin:acme-edge', displayName: 'Acme Edge' }], 'acme-edge-plugin'),
      [edgeReg],
      'preflight',
    );
    expect(edgeResult.hasActiveContributions).toBe(true);
    expect(edgeResult.hasErrors).toBe(true);
    expect(edgeResult.diagnostics.some(d => d.code === 'CONTRIBUTION_ACTIVATION_FAILED' && d.detail?.includes('nonexistentGatewaySlot'))).toBe(true);
  });

  test('allows explicit overridesBuiltin on an existing built-in, rejects non-existent built-in overrides, and falls back cleanly on deactivation', async () => {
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
    const manifest = makeManifest(
      [{ kind: 'custom', displayName: 'Custom Override', overridesBuiltin: true }],
      'custom-override-plugin',
    );

    const result = runDriverSession(driver, 'custom-override-plugin', manifest, [overrideReg], 'activate');
    expect(result.hasActiveContributions).toBe(true);
    expect(upstreamRegistry.get('custom')).not.toBe(originalBuiltin);
    expect(upstreamRegistry.getPluginOwner('custom')).toBe('custom-override-plugin');

    // Explicit overrides of existing built-in kinds are exempt from inUse blocking because uninstall restores the built-in.
    const listMetaSpy = vi.spyOn(repo.upstreams, 'listMeta');
    const usage = await driver.inspectUsage(new Map([[manifest.id, manifest]]), repo);
    expect(usage.get(manifest.id)).toEqual([]);
    expect(listMetaSpy).not.toHaveBeenCalled();

    expect(driver.deactivate('custom-override-plugin')).toBe(true);
    expect(upstreamRegistry.get('custom')).toBe(originalBuiltin);
    expect(upstreamRegistry.getPluginOwner('custom')).toBeNull();

    const ghostReg = makePluginRegistration({ kind: 'nonexistent-builtin' });
    const ghostManifest = makeManifest(
      [{ kind: 'nonexistent-builtin', displayName: 'Ghost', overridesBuiltin: true }],
      'ghost-override-plugin',
    );
    const ghostResult = runDriverSession(driver, 'ghost-override-plugin', ghostManifest, [ghostReg], 'activate');
    expect(ghostResult.hasActiveContributions).toBe(false);
    expect(ghostResult.hasErrors).toBe(true);
    expect(ghostResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      detail: 'nonexistent-builtin',
    }));
    expect(upstreamRegistry.has('nonexistent-builtin')).toBe(false);
  });

  test('isolates per-ProtocolOp compile failures, keeping healthy ops active and rejecting all-broken upstreams', () => {
    const validPipelines = createMockHttpPipelines('acme-partial-plugin:acme-partial');
    const partialReg = makePluginRegistration({
      kind: 'acme-partial-plugin:acme-partial',
      pipelines: {
        openaiChatCompletions: validPipelines.openaiChatCompletions!,
        openaiEmbeddings: makeBrokenPipeline() as unknown as NonNullable<UpstreamPipelineMap['openaiEmbeddings']>,
      },
    });
    const partialManifest = makeManifest(
      [{ kind: 'acme-partial-plugin:acme-partial', displayName: 'Acme Partial' }],
      'acme-partial-plugin',
    );

    const partialResult = runDriverSession(driver, 'acme-partial-plugin', partialManifest, [partialReg], 'activate');
    expect(partialResult.hasActiveContributions).toBe(true);
    expect(partialResult.hasErrors).toBe(true);
    expect(partialResult.diagnostics.some(d => d.code === 'CONTRIBUTION_ACTIVATION_FAILED')).toBe(true);
    const installed = upstreamRegistry.get('acme-partial-plugin:acme-partial');
    expect(installed.pipelines.openaiChatCompletions).toBeDefined();
    expect(installed.pipelines.openaiEmbeddings).toBeUndefined();

    const totalBrokenReg = makePluginRegistration({
      kind: 'acme-broken-plugin:acme-broken',
      pipelines: {
        openaiChatCompletions: makeBrokenPipeline() as unknown as NonNullable<UpstreamPipelineMap['openaiChatCompletions']>,
      },
    });
    const brokenManifest = makeManifest(
      [{ kind: 'acme-broken-plugin:acme-broken', displayName: 'Acme Broken' }],
      'acme-broken-plugin',
    );

    const brokenResult = runDriverSession(driver, 'acme-broken-plugin', brokenManifest, [totalBrokenReg], 'activate');
    expect(brokenResult.hasActiveContributions).toBe(false);
    expect(brokenResult.hasErrors).toBe(true);
    expect(brokenResult.diagnostics.some(d => d.code === 'CONTRIBUTION_ACTIVATION_FAILED')).toBe(true);
    expect(upstreamRegistry.has('acme-broken-plugin:acme-broken')).toBe(false);
    expect(cpRegistry.has('acme-broken-plugin:acme-broken')).toBe(false);
  });

  test('omits throwing createRoutes with CONTRIBUTION_ACTIVATION_FAILED while keeping pipelines active', () => {
    const reg = makePluginRegistration({ kind: 'acme-routes-plugin:acme-routes', throwOnCreateRoutes: true });
    const manifest = makeManifest(
      [{ kind: 'acme-routes-plugin:acme-routes', displayName: 'Acme Routes' }],
      'acme-routes-plugin',
    );

    const result = runDriverSession(driver, 'acme-routes-plugin', manifest, [reg], 'activate');
    expect(result.hasActiveContributions).toBe(true);
    expect(result.hasErrors).toBe(true);
    expect(result.diagnostics.some(d => d.code === 'CONTRIBUTION_ACTIVATION_FAILED')).toBe(true);
    expect(upstreamRegistry.has('acme-routes-plugin:acme-routes')).toBe(true);
    expect(cpRegistry.get('acme-routes-plugin:acme-routes').createRoutes).toBeUndefined();
  });

  test('batches inspectUsage in a single DB query, validates updates, and detects conflicts', async () => {
    const manifestA = makeManifest([{ kind: 'plugin-a:acme', displayName: 'Acme A' }], 'plugin-a');
    const manifestB = makeManifest([{ kind: 'plugin-b:beta', displayName: 'Beta' }], 'plugin-b');
    const regA = makePluginRegistration({ kind: 'plugin-a:acme' });
    const first = runDriverSession(driver, 'plugin-a', manifestA, [regA], 'activate');
    expect(first.hasActiveContributions).toBe(true);

    const regConflict = makePluginRegistration({ kind: 'plugin-a:acme' });
    const conflict = runDriverSession(driver, 'plugin-conflict', manifestA, [regConflict], 'activate');
    expect(conflict.hasActiveContributions).toBe(false);
    expect(conflict.diagnostics.some(d => d.code === 'SETUP_THROW' && d.message.includes('plugin-a'))).toBe(true);

    const repo = new InMemoryRepo();
    await saveUpstreamForTest(repo.upstreams, {
      id: 'up_acme_1',
      kind: 'plugin-a:acme',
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

    const listMetaSpy = vi.spyOn(repo.upstreams, 'listMeta');
    const batched = await driver.inspectUsage(new Map([
      [manifestA.id, manifestA],
      [manifestB.id, manifestB],
    ]), repo);
    expect(listMetaSpy).toHaveBeenCalledTimes(1);
    expect(batched.get('plugin-a')).toEqual([{
      contributionType: 'upstream',
      contributionId: 'plugin-a:acme',
      resourceId: 'up_acme_1',
      resourceName: 'Acme Prod',
    }]);
    expect(batched.get('plugin-b')).toEqual([]);

    const usageA = batched.get('plugin-a')!;
    const dropCheck = driver.validateUpdate(
      makeManifest([{ kind: 'plugin-a:other', displayName: 'Other' }], 'plugin-a'),
      usageA,
    );
    expect(dropCheck.ok).toBe(false);
    if (!dropCheck.ok) {
      expect(dropCheck.inUse).toEqual(usageA);
    }

    const keepCheck = driver.validateUpdate(
      makeManifest([
        { kind: 'plugin-a:acme', displayName: 'Acme' },
        { kind: 'plugin-a:other', displayName: 'Other' },
      ], 'plugin-a'),
      usageA,
    );
    expect(keepCheck.ok).toBe(true);
  });
});
