import { Hono } from 'hono';
import { beforeEach, describe, expect, test } from 'vitest';

import {
  ControlRoutesPluginDriver,
  type PluginControlRoutesApp,
} from '../../src/plugins/control-routes-driver.ts';
import type { PluginManifestEntry } from '@floway-dev/gateway-plugins';
import {
  HOST_CONTRACT_EPOCH,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  type PluginContributions,
  type PluginFileStore,
  type PluginKvStore,
  type PluginManifest,
  type PluginServerContext,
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
  readonly registerControlRoutes: (app: PluginControlRoutesApp) => void;
}

const makeServerContext = (pluginId: string): PluginServerContext & Record<string, unknown> => ({
  pluginId,
  kv: {} as PluginKvStore,
  files: {} as PluginFileStore,
});

describe('ControlRoutesPluginDriver', () => {
  let driver: ControlRoutesPluginDriver;

  beforeEach(() => {
    driver = new ControlRoutesPluginDriver();
  });

  test('preflights without mutating active entries, stores validated app + auth policy on activate, and deactivates cleanly', () => {
    const manifest = makeManifest('acme.routes', { controlRoutes: { auth: 'admin' } });
    const appInstance = new Hono().get('/status', c => c.json({ ok: true }));

    const preflightSession = driver.createSetupSession(manifest.id, manifest);
    const preflightCtx = makeServerContext(manifest.id);
    preflightSession.attachContext(preflightCtx);
    (preflightCtx as unknown as TestControlRoutesContext).registerControlRoutes(appInstance);

    const preflight = preflightSession.preflight();
    expect(preflight).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    });
    expect(driver.get(manifest.id)).toBeUndefined();

    const activateSession = driver.createSetupSession(manifest.id, manifest);
    const activateCtx = makeServerContext(manifest.id);
    activateSession.attachContext(activateCtx);
    (activateCtx as unknown as TestControlRoutesContext).registerControlRoutes(appInstance);

    const activated = activateSession.activate();
    expect(activated).toEqual({
      hasDeclaredContributions: true,
      hasActiveContributions: true,
      hasErrors: false,
      overlayChanged: true,
      diagnostics: [],
    });
    expect(driver.get(manifest.id)).toEqual({ app: appInstance, auth: 'admin' });

    expect(driver.deactivate(manifest.id)).toBe(true);
    expect(driver.deactivate(manifest.id)).toBe(false);
    expect(driver.get(manifest.id)).toBeUndefined();
  });

  test('throws on undeclared, duplicate, or invalid registerControlRoutes calls', () => {
    const undeclared = makeManifest('acme.none', {});
    const undeclaredSession = driver.createSetupSession(undeclared.id, undeclared);
    const undeclaredCtx = makeServerContext(undeclared.id);
    undeclaredSession.attachContext(undeclaredCtx);
    expect(
      () => (undeclaredCtx as unknown as TestControlRoutesContext).registerControlRoutes(new Hono()),
    ).toThrow();

    const declared = makeManifest('acme.dup', { controlRoutes: { auth: 'admin' } });
    const dupSession = driver.createSetupSession(declared.id, declared);
    const dupCtx = makeServerContext(declared.id);
    dupSession.attachContext(dupCtx);
    expect(
      () => (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes(
        { fetch: () => new Response('not hono') } as unknown as PluginControlRoutesApp,
      ),
    ).toThrow();

    (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes(new Hono());
    expect(
      () => (dupCtx as unknown as TestControlRoutesContext).registerControlRoutes(new Hono()),
    ).toThrow();
  });

  test('fails with diagnostics when controlRoutes is declared without calling registerControlRoutes', () => {
    const manifest = makeManifest('acme.broken', { controlRoutes: { auth: 'admin' } });

    const missingSession = driver.createSetupSession(manifest.id, manifest);
    missingSession.attachContext(makeServerContext(manifest.id));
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
  });

  test('clears stale route registration when a plugin removes contributions.controlRoutes on upgrade', () => {
    const pluginId = 'acme.upgrade';
    const initialManifest = makeManifest(pluginId, { controlRoutes: { auth: 'admin' } });
    const initialSession = driver.createSetupSession(pluginId, initialManifest);
    const initialCtx = makeServerContext(pluginId);
    initialSession.attachContext(initialCtx);
    (initialCtx as unknown as TestControlRoutesContext).registerControlRoutes(new Hono());
    initialSession.activate();
    expect(driver.get(pluginId)).toBeDefined();

    const noRoutesManifest = makeManifest(pluginId, {});
    const session = driver.createSetupSession(pluginId, noRoutesManifest);
    session.attachContext(makeServerContext(pluginId));

    expect(session.preflight().overlayChanged).toBe(false);
    expect(driver.get(pluginId)).toBeDefined();

    const activated = session.activate();
    expect(activated.overlayChanged).toBe(true);
    expect(activated.hasErrors).toBe(false);
    expect(driver.get(pluginId)).toBeUndefined();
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
