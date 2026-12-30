import type {
  ModelsCatalogFilter,
  ModelsCatalogFormatter,
} from '@floway-dev/gateway-data-plane/models-catalog';
import type { PluginBaseContext } from '@floway-dev/gateway-plugins-shared';

export interface UpstreamPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ModelsCatalogPluginContext extends PluginBaseContext {
  readonly registerModelsFilter: (id: string, filter: ModelsCatalogFilter) => void;
  readonly registerModelsFormatter: (id: string, formatter: ModelsCatalogFormatter) => void;
}

export interface ServerPluginContext<TRegistration = unknown>
  extends UpstreamPluginContext<TRegistration>, ModelsCatalogPluginContext {}
