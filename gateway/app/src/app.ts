import { HOST_SERVER_IMPORT } from './plugins/host-modules.ts';
import { UpstreamPluginDriver } from './plugins/upstream-driver.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from './upstreams/index.ts';
import { createControlPlaneApp } from '@floway-dev/gateway-control-plane';
import {
  mountDataPlane,
  rebuildCompiledDataPlane,
  type DataPlaneWithUpstreamKind,
} from '@floway-dev/gateway-data-plane';
import {
  initPluginManager,
  PluginManager,
  type PluginManagerOptions,
} from '@floway-dev/gateway-plugins';
import { controlPlaneAuthMiddleware } from '@floway-dev/gateway-runtime';
import {
  createUpstreamControlPlaneRegistry,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

// Builds the control-plane Hono instance bound to the built-in upstream
// registrations so its inferred return type exposes every generic and vendor
// route to Hono RPC clients without pulling the data plane into frontend type
// checks.
const createBuiltinControlPlaneApp = (
  registry: UpstreamControlPlaneRegistry<typeof BUILTIN_UPSTREAM_REGISTRATIONS>,
  pluginManager: PluginManager,
) => createControlPlaneApp(registry, pluginManager);

export type ControlPlaneAppType = ReturnType<typeof createBuiltinControlPlaneApp>;

export interface CreateAppOptions {
  readonly pluginManagerOptions?: Omit<PluginManagerOptions, 'hostImport'>;
}

// The data plane is mounted imperatively after the control-plane chain because
// the dashboard reaches /v1/chat/completions etc. by plain fetch rather than
// through the Hono RPC client.
export const createApp = (options?: CreateAppOptions) => {
  const registry = createUpstreamControlPlaneRegistry(BUILTIN_UPSTREAM_REGISTRATIONS);
  const pluginManager = new PluginManager(
    [
      new UpstreamPluginDriver(registry, {
        onUpstreamsChanged: () => {
          rebuildCompiledDataPlane();
        },
      }),
    ],
    {
      ...options?.pluginManagerOptions,
      hostImport: HOST_SERVER_IMPORT,
    },
  );
  initPluginManager(pluginManager);
  const honoApp = createBuiltinControlPlaneApp(registry, pluginManager);
  const withUpstreamKind: DataPlaneWithUpstreamKind | undefined =
    options?.pluginManagerOptions?.activationMode === 'lazy'
      ? (kind, bindings, fn) => pluginManager.withPluginLease({ upstreams: [kind] }, () => bindings, fn)
      : undefined;
  mountDataPlane(honoApp, withUpstreamKind === undefined ? undefined : { withUpstreamKind });
  // Require credentials before reporting 404 on unmatched paths so
  // unauthenticated probes cannot enumerate routes.
  honoApp.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return honoApp;
};
