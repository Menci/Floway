import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { PipelineStagePluginDriver } from '../../src/plugins/pipeline-stage-driver.ts';
import {
  pipelineStageRegistry,
  type PluginPipelineStep,
} from '@floway-dev/gateway-data-plane';
import type {
  GatewayRequest,
  GatewayServices,
  InboundHttpResponseValue,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import {
  getCompiledHttpRoute,
  getDataPlaneCompileStatsForTesting,
  resetCompiledDataPlaneForTesting,
  resetDataPlaneCompileStatsForTesting,
} from '@floway-dev/gateway-data-plane/testing';
import type { PluginManifestEntry } from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginManifest,
  type PluginPipelineStageContribution,
  type PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import { defineStep, defineTerminal, required, service } from '@floway-dev/pipeline';
import { installMockUpstreamRegistrations } from '@floway-dev/upstream/testing';
import { createMockControlPlaneRegistrations } from '@floway-dev/upstream-control-plane/testing';

const makeManifest = (
  pipelineStages: readonly PluginPipelineStageContribution[],
  id = 'acme-plugin',
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id,
  name: 'Acme Stage Plugin',
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions: { pipelineStages },
  server: { entry: 'server/index.mjs' },
});

interface TestPipelineStageContext {
  readonly registerPipelineStage: (id: unknown, step: unknown) => void;
}

const runDriverSession = (
  driver: PipelineStagePluginDriver,
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly (readonly [unknown, unknown])[],
  mode: 'preflight' | 'activate',
) => {
  const session = driver.createSetupSession(pluginId, manifest);
  const ctx: PluginServerContext & Record<string, unknown> = {
    pluginId,
    kv: {} as PluginServerContext['kv'],
    files: {} as PluginServerContext['files'],
  };
  session.attachContext(ctx);
  for (const [id, step] of registrations) {
    (ctx as unknown as TestPipelineStageContext).registerPipelineStage(id, step);
  }
  return mode === 'activate' ? session.activate() : session.preflight();
};

const makeNoopStep = (name: string): PluginPipelineStep =>
  defineStep({
    name,
    execute: async (req, scope) => await scope.next(req),
  });

describe('PipelineStagePluginDriver', () => {
  let driver: PipelineStagePluginDriver;

  beforeEach(() => {
    const builtins = createMockControlPlaneRegistrations();
    installMockUpstreamRegistrations(builtins.map(r => r.runtime));
    pipelineStageRegistry.clearAllForTesting();
    resetCompiledDataPlaneForTesting();
    driver = new PipelineStagePluginDriver();
  });

  afterEach(() => {
    pipelineStageRegistry.clearAllForTesting();
    resetCompiledDataPlaneForTesting();
  });

  test('preflights without polluting active cache, adopts activation compiles, isolates unrelated routes, and restores retained baselines on deactivation', () => {
    const afterParseStage: PluginPipelineStep = defineStep({
      name: 'acme:patch-model',
      services: service<GatewayServices>(),
      request: {
        needs: { modelId: required<GatewayRequest['modelId']>() },
        provides: { modelId: required<GatewayRequest['modelId']>() },
      },
      execute: async (req, scope) => await scope.next({
        ...req,
        modelId: req.modelId,
      }),
    });
    const perAttemptStage: PluginPipelineStep = defineStep({
      name: 'acme:inspect-attempt',
      services: service<GatewayServices>(),
      request: {
        needs: { candidate: required<GatewayRequest['candidate']>() },
      },
      execute: async (req, scope) => await scope.next(req),
    });

    const manifest = makeManifest([
      {
        id: 'acme-plugin:patch-model',
        anchor: 'after-parse',
        routes: ['openaiChatCompletions'],
        order: 10,
      },
      {
        id: 'acme-plugin:inspect-attempt',
        anchor: 'per-attempt',
        routes: ['openaiChatCompletions'],
        order: 20,
      },
    ]);

    const baselineChat = getCompiledHttpRoute('openaiChatCompletions');
    const baselineEmbeddings = getCompiledHttpRoute('openaiEmbeddings');
    resetDataPlaneCompileStatsForTesting();

    const preflight = runDriverSession(
      driver,
      'acme-plugin',
      manifest,
      [
        ['acme-plugin:patch-model', afterParseStage],
        ['acme-plugin:inspect-attempt', perAttemptStage],
      ],
      'preflight',
    );
    expect(preflight.hasDeclaredContributions).toBe(true);
    expect(preflight.hasActiveContributions).toBe(true);
    expect(preflight.hasErrors).toBe(false);
    expect(preflight.overlayChanged).toBe(false);
    expect(preflight.diagnostics).toEqual([]);
    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'after-parse')).toEqual([]);
    expect(getDataPlaneCompileStatsForTesting()).toMatchObject({
      total: 1,
      byKind: { 'http-route': 1, 'preflight-stage-standalone': 0 },
    });

    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(baselineChat);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);

    const activated = runDriverSession(
      driver,
      'acme-plugin',
      manifest,
      [
        ['acme-plugin:patch-model', afterParseStage],
        ['acme-plugin:inspect-attempt', perAttemptStage],
      ],
      'activate',
    );
    expect(activated.hasActiveContributions).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(activated.overlayChanged).toBe(true);
    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'after-parse')).toHaveLength(1);
    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'per-attempt')).toHaveLength(1);
    expect(getDataPlaneCompileStatsForTesting()).toMatchObject({
      total: 1,
      byKind: { 'http-route': 1, 'preflight-stage-standalone': 0 },
    });

    resetDataPlaneCompileStatsForTesting();
    const activatedChat = getCompiledHttpRoute('openaiChatCompletions');
    expect(activatedChat).not.toBe(baselineChat);
    expect(getCompiledHttpRoute('openaiEmbeddings')).toBe(baselineEmbeddings);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);

    const reactivated = runDriverSession(
      driver,
      'acme-plugin',
      manifest,
      [
        ['acme-plugin:patch-model', afterParseStage],
        ['acme-plugin:inspect-attempt', perAttemptStage],
      ],
      'activate',
    );
    expect(reactivated.overlayChanged).toBe(false);

    driver.commitChanges();

    expect(driver.deactivate('acme-plugin')).toBe(true);
    expect(driver.deactivate('acme-plugin')).toBe(false);
    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'after-parse')).toEqual([]);

    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(baselineChat);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);

    const embeddingsManifest = makeManifest([
      {
        id: 'embed-plugin:noop',
        anchor: 'after-parse',
        routes: ['openaiEmbeddings'],
      },
    ], 'embed-plugin');
    const activatedEmbed = runDriverSession(
      driver,
      'embed-plugin',
      embeddingsManifest,
      [['embed-plugin:noop', makeNoopStep('embed-plugin:noop')]],
      'activate',
    );
    expect(activatedEmbed.hasActiveContributions).toBe(true);
    expect(activatedEmbed.hasErrors).toBe(false);

    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(baselineChat);
    expect(getCompiledHttpRoute('openaiEmbeddings')).not.toBe(baselineEmbeddings);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);
    expect(driver.deactivate('embed-plugin')).toBe(true);
  });

  test('catches non-Step objects via compose() and invalid dataflow (missing needs and wildcard incompatibility) via compile()', () => {
    const baselineChat = getCompiledHttpRoute('openaiChatCompletions');

    const terminal = defineTerminal({
      name: 'acme:not-a-step',
      response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
      execute: async () => {
        throw new Error('never');
      },
    });
    const terminalResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ id: 'acme-plugin:invalid', anchor: 'before-read-body', routes: ['openaiChatCompletions'] }]),
      [['acme-plugin:invalid', terminal]],
      'preflight',
    );
    expect(terminalResult.hasActiveContributions).toBe(false);
    expect(terminalResult.hasErrors).toBe(true);
    expect(terminalResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
    }));

    const missingNeedStep = defineStep({
      name: 'acme:missing-need',
      request: { needs: { nonexistentSlot: required<string>() } },
      execute: async (req, scope) => await scope.next(req),
    });
    const missingNeedResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ id: 'acme-plugin:missing-need', anchor: 'per-attempt', routes: ['openaiChatCompletions'] }]),
      [['acme-plugin:missing-need', missingNeedStep]],
      'activate',
    );
    expect(missingNeedResult.hasActiveContributions).toBe(false);
    expect(missingNeedResult.hasErrors).toBe(true);
    expect(missingNeedResult.overlayChanged).toBe(false);
    expect(missingNeedResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      detail: expect.stringContaining('nonexistentSlot'),
    }));

    const requiresModelStep = defineStep({
      name: 'acme:requires-model',
      request: { needs: { modelId: required<string>() } },
      execute: async (req, scope) => await scope.next(req),
    });
    const wildcardResult = runDriverSession(
      driver,
      'acme-plugin',
      makeManifest([{ id: 'acme-plugin:requires-model', anchor: 'after-parse' }]),
      [['acme-plugin:requires-model', requiresModelStep]],
      'preflight',
    );
    expect(wildcardResult.hasActiveContributions).toBe(false);
    expect(wildcardResult.hasErrors).toBe(true);
    expect(wildcardResult.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      message: expect.stringContaining('alphaSearch'),
    }));

    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'per-attempt')).toEqual([]);
    resetDataPlaneCompileStatsForTesting();
    expect(getCompiledHttpRoute('openaiChatCompletions')).toBe(baselineChat);
    expect(getDataPlaneCompileStatsForTesting().total).toBe(0);
  });

  test('validates manifest declaration parity (invalid, missing, undeclared, and duplicate stage ids)', () => {
    const manifest = makeManifest([
      { id: 'acme-plugin:one', anchor: 'before-read-body', routes: ['openaiChatCompletions'] },
    ]);
    const noop = makeNoopStep('acme:noop');

    const invalidId = runDriverSession(driver, 'acme-plugin', manifest, [['', noop]], 'preflight');
    expect(invalidId.hasActiveContributions).toBe(false);
    expect(invalidId.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
    }));

    const missing = runDriverSession(driver, 'acme-plugin', manifest, [], 'preflight');
    expect(missing.hasActiveContributions).toBe(false);
    expect(missing.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
      detail: 'acme-plugin:one',
    }));

    const undeclared = runDriverSession(
      driver,
      'acme-plugin',
      manifest,
      [
        ['acme-plugin:one', noop],
        ['acme-plugin:undeclared', noop],
      ],
      'preflight',
    );
    expect(undeclared.hasActiveContributions).toBe(true);
    expect(undeclared.hasErrors).toBe(true);
    expect(undeclared.diagnostics).toContainEqual(expect.objectContaining({
      code: 'SETUP_THROW',
      detail: 'acme-plugin:undeclared',
    }));

    const duplicate = runDriverSession(
      driver,
      'acme-plugin',
      manifest,
      [
        ['acme-plugin:one', noop],
        ['acme-plugin:one', noop],
      ],
      'preflight',
    );
    expect(duplicate.hasActiveContributions).toBe(true);
    expect(duplicate.hasErrors).toBe(true);
  });

  test('orders stages deterministically by (order ?? 0, id) and matches lazy lease requirements accurately', async () => {
    const manifestA = makeManifest([
      { id: 'plugin-a:zeta', anchor: 'after-parse', routes: ['openaiChatCompletions'] },
      { id: 'plugin-a:alpha', anchor: 'after-parse', routes: ['openaiChatCompletions'] },
      { id: 'plugin-a:early', anchor: 'after-parse', routes: ['openaiChatCompletions'], order: -5 },
    ], 'plugin-a');
    const manifestB = makeManifest([
      { id: 'plugin-b:wildcard', anchor: 'after-parse', order: 0 },
    ], 'plugin-b');

    runDriverSession(
      driver,
      'plugin-a',
      manifestA,
      [
        ['plugin-a:zeta', makeNoopStep('plugin-a:zeta')],
        ['plugin-a:alpha', makeNoopStep('plugin-a:alpha')],
        ['plugin-a:early', makeNoopStep('plugin-a:early')],
      ],
      'activate',
    );
    runDriverSession(
      driver,
      'plugin-b',
      manifestB,
      [['plugin-b:wildcard', makeNoopStep('plugin-b:wildcard')]],
      'activate',
    );

    const ordered = pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'after-parse');
    expect(ordered.map(stage => stage.id)).toEqual([
      'plugin-a:early',
      'plugin-a:alpha',
      'plugin-a:zeta',
      'plugin-b:wildcard',
    ]);

    const entries: PluginManifestEntry[] = [
      { id: 'plugin-a', manifest: manifestA },
      { id: 'plugin-b', manifest: manifestB },
    ];
    expect(await driver.resolveMatchingPluginIds(entries, {}, { pipelineStages: ['openaiChatCompletions'] }))
      .toEqual(['plugin-a', 'plugin-b']);
    expect(await driver.resolveMatchingPluginIds(entries, {}, { pipelineStages: ['openaiEmbeddings'] }))
      .toEqual(['plugin-b']);
    expect(await driver.resolveMatchingPluginIds(entries, {}, { upstreams: ['custom'] }))
      .toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, {})).toEqual(['plugin-a', 'plugin-b']);
  });

  test('validates both standalone and merged overlays (rejecting cross-plugin dependency and cross-plugin consume conflicts)', () => {
    const providerManifest = makeManifest([
      {
        id: 'plugin-a:provide-limit',
        anchor: 'before-read-body',
        routes: ['openaiChatCompletions'],
        order: 0,
      },
    ], 'plugin-a');
    const providerStep = defineStep({
      name: 'plugin-a:provide-limit',
      request: {
        provides: { 'inbound.http.maxBodyBytes': required<number>() },
      },
      execute: async (req, scope) => await scope.next({ ...req, 'inbound.http.maxBodyBytes': 1024 }),
    });

    const activatedA = runDriverSession(
      driver,
      'plugin-a',
      providerManifest,
      [['plugin-a:provide-limit', providerStep]],
      'activate',
    );
    expect(activatedA.hasActiveContributions).toBe(true);
    expect(activatedA.hasErrors).toBe(false);
    driver.commitChanges();

    const consumerManifest = makeManifest([
      {
        id: 'plugin-b:require-limit',
        anchor: 'before-read-body',
        routes: ['openaiChatCompletions'],
        order: 10,
      },
    ], 'plugin-b');
    const consumerStep = defineStep({
      name: 'plugin-b:require-limit',
      request: {
        needs: { 'inbound.http.maxBodyBytes': required<number>() },
      },
      execute: async (req, scope) => await scope.next(req),
    });

    const activateB = runDriverSession(
      driver,
      'plugin-b',
      consumerManifest,
      [['plugin-b:require-limit', consumerStep]],
      'activate',
    );
    expect(activateB.hasActiveContributions).toBe(false);
    expect(activateB.hasErrors).toBe(true);
    expect(activateB.overlayChanged).toBe(false);
    expect(activateB.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      detail: expect.stringContaining('inbound.http.maxBodyBytes'),
    }));
    expect(pipelineStageRegistry.snapshot().getStagesFor('openaiChatCompletions', 'before-read-body').map(stage => stage.id))
      .toEqual(['plugin-a:provide-limit']);

    const readerManifest = makeManifest([
      {
        id: 'plugin-d:read-headers',
        anchor: 'after-parse',
        routes: ['openaiChatCompletions'],
        order: 20,
      },
    ], 'plugin-d');
    const readerStep = defineStep({
      name: 'plugin-d:read-headers',
      request: {
        needs: { 'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>() },
      },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(
      runDriverSession(driver, 'plugin-d', readerManifest, [['plugin-d:read-headers', readerStep]], 'activate').hasErrors,
    ).toBe(false);

    // Restore `inbound.http.headers` at order 30 so `plugin-c` passes standalone
    // validation, isolating the failure to the merged overlay with `plugin-d` at order 20.
    const splitManifest = makeManifest([
      {
        id: 'plugin-c:consume-headers',
        anchor: 'after-parse',
        routes: ['openaiChatCompletions'],
        order: 10,
      },
      {
        id: 'plugin-c:restore-headers',
        anchor: 'after-parse',
        routes: ['openaiChatCompletions'],
        order: 30,
      },
    ], 'plugin-c');
    const consumeHeadersStep = defineStep({
      name: 'plugin-c:consume-headers',
      request: {
        needs: { 'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>() },
        consumes: ['inbound.http.headers'],
      },
      execute: async (req, scope) => {
        const { 'inbound.http.headers': _headers, ...rest } = req;
        return await scope.next(rest);
      },
    });
    const restoreHeadersStep = defineStep({
      name: 'plugin-c:restore-headers',
      request: {
        provides: { 'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>() },
      },
      execute: async (req, scope) => await scope.next({ ...req, 'inbound.http.headers': [] }),
    });
    const mergedConflict = runDriverSession(
      driver,
      'plugin-c',
      splitManifest,
      [
        ['plugin-c:consume-headers', consumeHeadersStep],
        ['plugin-c:restore-headers', restoreHeadersStep],
      ],
      'preflight',
    );
    expect(mergedConflict.hasActiveContributions).toBe(false);
    expect(mergedConflict.hasErrors).toBe(true);
    expect(mergedConflict.diagnostics).toContainEqual(expect.objectContaining({
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      detail: expect.stringContaining('inbound.http.headers'),
    }));

    expect(driver.deactivate('plugin-a')).toBe(true);
    expect(driver.deactivate('plugin-d')).toBe(true);
    driver.commitChanges();
    expect(() => getCompiledHttpRoute('openaiChatCompletions')).not.toThrow();
  });

  test('PluginPipelineStep accepts standard GatewayServices steps and rejects services.provides at compile time', () => {
    const validStep: PluginPipelineStep = defineStep({
      name: 'acme:valid-step',
      services: service<GatewayServices>(),
      execute: async (req, scope) => await scope.next(req),
    });
    expect(validStep.name).toBe('acme:valid-step');

    const serviceOverrideStep = defineStep({
      name: 'acme:override-services',
      services: {
        needs: service<GatewayServices>(),
        provides: service<Pick<GatewayServices, 'fileStore'>>(),
      },
      execute: async (req, scope) => await scope.next(req, {
        services: { fileStore: scope.services.fileStore },
      }),
    });
    // @ts-expect-error PluginPipelineStep rejects steps that declare services.provides
    const rejected: PluginPipelineStep = serviceOverrideStep;
    expect(rejected.name).toBe('acme:override-services');
  });
});
