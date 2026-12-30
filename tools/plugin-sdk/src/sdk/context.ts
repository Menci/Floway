import type {
  PluginBaseContext,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration = unknown> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ServerPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamPluginContext<TUpstreamRegistration> {}

export interface UpstreamWebPluginContext<TRegistration = unknown> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface WebPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamWebPluginContext<TUpstreamRegistration> {}
