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

/** Server-side context passed to an upstream plugin's `setup(ctx)` entrypoint. */
export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export type PluginPanelComponent =
  | ((props: PluginPanelProps) => unknown)
  | (new (props: PluginPanelProps) => unknown);

export interface PanelWebPluginContext extends PluginBaseContext {
  readonly registerPanel: (component: PluginPanelComponent) => void;
}

/** Browser-side context passed to an upstream plugin's web `setup(ctx)` entrypoint. */
export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}
