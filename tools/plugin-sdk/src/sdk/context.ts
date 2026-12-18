import type { PluginBaseContext } from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
