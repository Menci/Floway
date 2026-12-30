import type {
  PluginBaseContext,
  PluginScheduledJobHandler,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

/** Setup-time server context passed to `setup(ctx)` for plugins declaring `contributions.scheduledJobs`. */
export interface ScheduledJobsPluginContext extends PluginServerContext {
  /** Must be called once per `<pluginId>:<slug>` declared under `contributions.scheduledJobs` (undeclared or missing IDs fail setup). */
  readonly registerScheduledJob: (id: string, handler: PluginScheduledJobHandler) => void;
}

export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
