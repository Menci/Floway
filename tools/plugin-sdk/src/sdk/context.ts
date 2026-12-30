import type {
  PluginBaseContext,
  PluginPanelProps,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginControlRoutesAppLike {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly routes: readonly unknown[];
}

export interface UpstreamPluginContext<TRegistration = unknown> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ServerPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamPluginContext<TUpstreamRegistration> {
  readonly registerControlRoutes: (app: PluginControlRoutesAppLike) => void;
}

export type PluginPanelComponent =
  | ((props: PluginPanelProps) => unknown)
  | (new (props: PluginPanelProps) => unknown);

export interface UpstreamWebPluginContext<TRegistration = unknown> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface WebPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamWebPluginContext<TUpstreamRegistration> {
  readonly registerPanel: (component: PluginPanelComponent) => void;
}
