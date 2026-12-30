import type {
  ModelsCatalogFormatter,
  ModelsCatalogTransform,
} from '@floway-dev/gateway-data-plane/models-catalog';
import type {
  PluginBaseContext,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration = unknown> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ModelsCatalogPluginContext extends PluginServerContext {
  readonly registerModelsTransform: (id: string, transform: ModelsCatalogTransform) => void;
  readonly registerModelsFormatter: (id: string, formatter: ModelsCatalogFormatter) => void;
}

export interface ServerPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamPluginContext<TUpstreamRegistration>, ModelsCatalogPluginContext {}

export interface UpstreamWebPluginContext<TRegistration = unknown> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface WebPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamWebPluginContext<TUpstreamRegistration> {}
