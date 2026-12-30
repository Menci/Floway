import { Hono } from 'hono';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ControlRoutesPluginDriver,
  createPluginControlRoutesRegistry,
  type PluginControlRoutesFactory,
  type PluginControlRoutesRegistry,
} from '../../src/plugins/control-routes-driver.ts';
import type { PluginManifestEntry } from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginContributions,
  type PluginManifest,
} from '@floway-dev/gateway-plugins-shared';

const makeManifest = (
  id: string,
  contributions: PluginContributions,
): PluginManifest => ({
  schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  id,
  name: id,
  version: '1.0.0',
  hostCompat: { hostContractEpoch: HOST_CONTRACT_EPOCH },
  contributions,
  server: { entry: 'server/index.mjs' },
});

interface TestControlRoutesContext {
  readonly registerControlRoutes: (factory: PluginControlRoutesFactory) => void;
}

describe('ControlRoutesPluginDriver & PluginControlRoutesRegistry', () => {
  let registry: PluginControlRoutesRegistry;
  let driver: ControlRoutesPluginDriver;

  beforeEach(() => {
    registry = createPluginControlRoutesRegistry();
    driver = new ControlRoutesPluginDriver(registry);
  });

  test('preflights without mutating registry, activates standard-tier Hono factory, notifies subscribers synchronously, and deactivates cleanly', () => {
    const notifications = vi.fn<() => void>();
    const unsubscribe = registry.subscribe(notifications);

    const manifest = makeManifest('acme.routes', { controlRoutes: { auth: 'admin' } });
    const factory: PluginControlRoutesFactory = () => new Hono().get('/status', c => c.json({ ok: true }));

    const session = driver.createSetupSession(manifest.id, manifest);
    const ctx: Record<string, unknown> = { pluginId: manifest.id };
    session.attachContext(ctx);
    (ctx as unknown as TestControlRoutesContext).registerControlRoutes(factory);

    const preflight = session.preflight();
    expect(preflight).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    });
    expect(registry.has(manifest.id)).toBe(false);
    expect(notifications).not.toHaveBeenCalled();

    const activated = session.activate();
    expect(activated).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: true,
      diagnostics: [],
    });
    expect(registry.get(manifest.id)).toBe(factory);
    expect(notifications).toHaveBeenCalledTimes(1);

    expect(driver.deactivate(manifest.id)).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(2);
    expect(driver.deactivate(manifest.id)).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(2);
    expect(registry.has(manifest.id)).toBe(false);

    unsubscribe();
  });

  test('throws on undeclared, duplicate, or non-function registerControlRoutes calls', () => {
    const undeclared = makeManifest('acme.none', {});
    const undeclaredSession = driver.createSetupSession(undeclared.id, undeclared);
    const undeclaredCtx: Record<string, unknown> = { pluginId: undeclared.id };
    undeclaredSession.attachContext(undeclaredCtx);
    expect(
      () => (undeclaredCtx as unknown as TestControlRoutesContext).registerControlRoutes(() => new Hono()),
    ).toThrow(/without declaring contributions\.controlRoutes/);

    const declared = makeManifest('acme.dup', { controlRoutes: { auth: 'admin' } });
    const dupSession = driver.createSetupSession(declared.id, declared);
    const dupCtx: Record<string, unknown> = { pluginId: declared.id };
    dupSession.attachContext(dupCtx);
    expect(
      () => (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes('bad' as unknown as PluginControlRoutesFactory),
    ).toThrow(/expects a factory function/);

    (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes(() => new Hono());
    expect(
      () => (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes(() => new Hono()),
    ).toThrow(/more than once/);
  });

  test('fails with diagnostics when controlRoutes is declared without registering or when factory throws / returns invalid object', () => {
    const manifest = makeManifest('acme.broken', { controlRoutes: { auth: 'admin' } });

    const missingSession = driver.createSetupSession(manifest.id, manifest);
    missingSession.attachContext({ pluginId: manifest.id });
    const missingSummary = missingSession.preflight();
    expect(missingSummary.hasDeclaredContributions).toBe(true);
    expect(missingSummary.hasActiveContributions).toBe(false);
    expect(missingSummary.hasErrors).toBe(true);
    expect(missingSummary.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        detail: 'controlRoutes',
      }),
    ]);

    const throwingSession = driver.createSetupSession(manifest.id, manifest);
    const throwingCtx: Record<string, unknown> = { pluginId: manifest.id };
    throwingSession.attachContext(throwingCtx);
    (throwingCtx as unknown as TestControlRoutesContext).registerControlRoutes(() => {
      throw new Error('factory boom');
    });
    const throwingSummary = throwingSession.activate();
    expect(throwingSummary.hasActiveContributions).toBe(false);
    expect(throwingSummary.hasErrors).toBe(true);
    expect(throwingSummary.diagnostics).toEqual([
      expect.objectContaining({
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        detail: 'factory boom',
      }),
    ]);

    const invalidReturnSession = driver.createSetupSession(manifest.id, manifest);
    const invalidReturnCtx: Record<string, unknown> = { pluginId: manifest.id };
    invalidReturnSession.attachContext(invalidReturnCtx);
    (invalidReturnCtx as unknown as TestControlRoutesContext).registerControlRoutes(
      () => ({ fetch: () => new Response('not hono') }) as never,
    );
    const invalidSummary = invalidReturnSession.preflight();
    expect(invalidSummary.hasActiveContributions).toBe(false);
    expect(invalidSummary.diagnostics[0]?.code).toBe('CONTRIBUTION_ACTIVATION_FAILED');
  });

  test('clears stale route registration when a plugin removes contributions.controlRoutes on upgrade', () => {
    const pluginId = 'acme.upgrade';
    registry.set(pluginId, () => new Hono());

    const noRoutesManifest = makeManifest(pluginId, {});
    const session = driver.createSetupSession(pluginId, noRoutesManifest);
    session.attachContext({ pluginId });

    expect(session.preflight().overlayChanged).toBe(false);
    expect(registry.has(pluginId)).toBe(true);

    const activated = session.activate();
    expect(activated.overlayChanged).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(registry.has(pluginId)).toBe(false);
  });

  test('resolves lazy lease matching strictly for requested controlRoutes plugin IDs', async () => {
    const entries: readonly PluginManifestEntry[] = [
      { id: 'plugin.alpha', manifest: makeManifest('plugin.alpha', { controlRoutes: { auth: 'admin' } }) },
      { id: 'plugin.beta', manifest: makeManifest('plugin.beta', { controlRoutes: { auth: 'authenticated' } }) },
      { id: 'plugin.plain', manifest: makeManifest('plugin.plain', {}) },
    ];

    expect(await driver.resolveMatchingPluginIds(entries, null, undefined)).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, null, { upstreams: ['plugin.alpha'] })).toEqual([]);
    expect(await driver.resolveMatchingPluginIds(entries, null, { controlRoutes: ['plugin.alpha', 'plugin.plain'] })).toEqual([
      'plugin.alpha',
    ]);
  });
});
