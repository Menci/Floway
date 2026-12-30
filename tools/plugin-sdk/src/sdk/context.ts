import type {
  PluginBaseContext,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

/** Server-side context passed to an upstream plugin's `setup(ctx)` entrypoint. */
export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

/** Browser-side context passed to an upstream plugin's web `setup(ctx)` entrypoint. */
export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
