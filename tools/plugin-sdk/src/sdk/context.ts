import type {
  PluginBaseContext,
  PluginPanelProps,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginControlRoutesAppLike {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly routes: readonly unknown[];
}

export type PluginControlRoutesFactory = () => PluginControlRoutesAppLike;

export interface ControlRoutesPluginContext extends PluginServerContext {
  readonly registerControlRoutes: (factory: PluginControlRoutesFactory) => void;
}

export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export type PluginPanelComponent =
  | ((props: PluginPanelProps) => unknown)
  | (new (props: PluginPanelProps) => unknown);

export interface PanelWebPluginContext extends PluginBaseContext {
  readonly registerPanel: (component: PluginPanelComponent) => void;
}

export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
