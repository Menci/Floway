import { HOST_SERVER_IMPORT } from './plugins/host-modules.ts';
import { UpstreamPluginDriver } from './plugins/upstream-driver.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from './upstreams/index.ts';
import {
  ControlRoutesPluginDriver,
  createControlPlaneApp,
  createPluginControlRoutesRegistry,
} from '@floway-dev/gateway-control-plane';
import {
  mountDataPlane,
  type DataPlaneWithUpstreamKind,
} from '@floway-dev/gateway-data-plane';
import {
  PluginManager,
  type PluginManagerOptions,
} from '@floway-dev/gateway-plugins';
import { controlPlaneAuthMiddleware } from '@floway-dev/gateway-runtime';
import { createUpstreamControlPlaneRegistry } from '@floway-dev/upstream-control-plane';

// Control-plane Hono app type bound to the built-in upstream registrations so
// Hono RPC clients infer every generic and vendor route without pulling the
// data plane into frontend type checks.
export type ControlPlaneAppType = ReturnType<typeof createControlPlaneApp<typeof BUILTIN_UPSTREAM_REGISTRATIONS>>;

export interface CreateAppOptions {
  readonly pluginManagerOptions?: Omit<PluginManagerOptions, 'hostImport'>;
}

// The data plane is mounted imperatively after the control-plane chain because
// the dashboard reaches /v1/chat/completions etc. by plain fetch rather than
// through the Hono RPC client.
export const createApp = (options?: CreateAppOptions) => {
  const registry = createUpstreamControlPlaneRegistry(BUILTIN_UPSTREAM_REGISTRATIONS);
  const controlRoutesRegistry = createPluginControlRoutesRegistry();
  const pluginManager = new PluginManager(
    [
      new UpstreamPluginDriver(registry),
      new ControlRoutesPluginDriver(controlRoutesRegistry),
    ],
    {
      ...options?.pluginManagerOptions,
      hostImport: HOST_SERVER_IMPORT,
    },
  );
  const app = createControlPlaneApp(registry, pluginManager, controlRoutesRegistry);
  const withUpstreamKind: DataPlaneWithUpstreamKind | undefined =
    options?.pluginManagerOptions?.activationMode === 'lazy'
      ? (kind, bindings, fn) => pluginManager.withPluginLease({ upstreams: [kind] }, () => bindings, fn)
      : undefined;
  mountDataPlane(app, withUpstreamKind === undefined ? undefined : { withUpstreamKind });
  // Require credentials before reporting 404 on unmatched paths so
  // unauthenticated probes cannot enumerate routes.
  app.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return { app, pluginManager };
};
