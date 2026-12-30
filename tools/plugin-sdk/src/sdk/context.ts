import type {
  PluginBaseContext,
  PluginScheduledJobHandler,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ScheduledJobsPluginContext extends PluginServerContext {
  readonly registerScheduledJob: (id: string, handler: PluginScheduledJobHandler) => void;
}

export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
