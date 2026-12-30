import { CustomModelMetadataPluginDriver } from './plugins/custom-model-metadata-driver.ts';
import { HOST_SERVER_IMPORT } from './plugins/host-modules.ts';
import { ModelsCatalogPluginDriver } from './plugins/models-catalog-driver.ts';
import { PipelineStagePluginDriver } from './plugins/pipeline-stage-driver.ts';
import { UpstreamPluginDriver } from './plugins/upstream-driver.ts';
import { BUILTIN_UPSTREAM_REGISTRATIONS } from './upstreams/index.ts';
import {
  ControlRoutesPluginDriver,
  createControlPlaneApp,
} from '@floway-dev/gateway-control-plane';
import {
  mountDataPlane,
  type DataPlaneWithPluginLease,
} from '@floway-dev/gateway-data-plane';
import {
  PluginManager,
  ScheduledJobsPluginDriver,
  type PluginManagerOptions,
  type PluginScheduledJobExecutor,
} from '@floway-dev/gateway-plugins';
import type { Repo } from '@floway-dev/gateway-repo';
import { controlPlaneAuthMiddleware } from '@floway-dev/gateway-runtime';
import type { FileStore } from '@floway-dev/platform';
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
  const controlRoutesDriver = new ControlRoutesPluginDriver();
  const scheduledJobsDriver = new ScheduledJobsPluginDriver();
  const pluginManager = new PluginManager(
    [
      new UpstreamPluginDriver(registry),
      new CustomModelMetadataPluginDriver(),
      new ModelsCatalogPluginDriver(),
      new PipelineStagePluginDriver(),
      scheduledJobsDriver,
      controlRoutesDriver,
    ],
    {
      ...options?.pluginManagerOptions,
      hostImport: HOST_SERVER_IMPORT,
    },
  );
  const app = createControlPlaneApp(registry, pluginManager, controlRoutesDriver);
  const withPluginLease: DataPlaneWithPluginLease | undefined =
    options?.pluginManagerOptions?.activationMode === 'lazy'
      ? (requirements, bindings, fn) => pluginManager.withPluginLease(requirements, () => bindings, fn)
      : undefined;
  mountDataPlane(app, withPluginLease === undefined ? undefined : { withPluginLease });
  const createPluginScheduledJobExecutor = (
    bindings: { readonly repo: Repo; readonly fileStore: FileStore },
  ): PluginScheduledJobExecutor =>
    scheduledJobsDriver.createExecutor(pluginManager, bindings);
  // Require credentials before reporting 404 on unmatched paths so
  // unauthenticated probes cannot enumerate routes.
  app.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return { app, pluginManager, createPluginScheduledJobExecutor };
};
