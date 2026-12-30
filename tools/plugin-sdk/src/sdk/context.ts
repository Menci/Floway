import type {
  PluginBaseContext,
  PluginPanelProps as SharedPluginPanelProps,
  PluginPanelTranslator,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginControlRoutesAppLike {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly routes: readonly unknown[];
}

export type PluginControlRoutesFactory<
  TApp extends PluginControlRoutesAppLike = PluginControlRoutesAppLike,
> = () => TApp;

export interface ControlRoutesPluginContext<
  TApp extends PluginControlRoutesAppLike = PluginControlRoutesAppLike,
> extends PluginServerContext {
  readonly registerControlRoutes: (factory: PluginControlRoutesFactory<TApp>) => void;
}

export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export type PluginPanelFetch = (
  input: Request | URL | string,
  init?: RequestInit,
) => Promise<Response>;

export type PluginPanelProps = SharedPluginPanelProps<PluginPanelFetch>;

export type PluginPanelComponent<TProps = PluginPanelProps> =
  | ((props: TProps) => unknown)
  | (new (props: TProps) => unknown);

export interface PanelWebPluginContext<
  TComponent = PluginPanelComponent<PluginPanelProps>,
> extends PluginBaseContext {
  readonly registerPanel: (component: TComponent) => void;
}

export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export type { PluginPanelTranslator };
