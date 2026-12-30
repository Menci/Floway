import type {
  ModelsCatalogFormatter,
  ModelsCatalogTransform,
} from '@floway-dev/gateway-data-plane/models-catalog';
import type { PluginPipelineStep } from '@floway-dev/gateway-data-plane/pipeline-stages';
import type {
  PluginBaseContext,
  PluginPanelLoader,
  PluginPanelProps,
  PluginScheduledJobHandler,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

export interface PluginControlRoutesAppLike {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly routes: readonly unknown[];
}

export interface UpstreamPluginContext<TRegistration = unknown> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ModelsCatalogPluginContext extends PluginServerContext {
  readonly registerModelsTransform: (id: string, transform: ModelsCatalogTransform) => void;
  readonly registerModelsFormatter: (id: string, formatter: ModelsCatalogFormatter) => void;
}

export interface PipelineStagePluginContext extends PluginServerContext {
  readonly registerPipelineStage: (id: string, step: PluginPipelineStep) => void;
}

export interface ServerPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamPluginContext<TUpstreamRegistration>,
  ModelsCatalogPluginContext,
  PipelineStagePluginContext {
  readonly registerCustomModelMetadata: (enricher: CustomModelMetadataEnricher) => void;
  readonly registerScheduledJob: (id: string, handler: PluginScheduledJobHandler) => void;
  readonly registerControlRoutes: (app: PluginControlRoutesAppLike) => void;
}

export type PluginPanelComponent<TData = unknown> =
  | ((props: PluginPanelProps<TData>) => unknown)
  | (new (props: PluginPanelProps<TData>) => unknown);

export interface PluginPanelRegistration<TData = unknown> {
  readonly component: PluginPanelComponent<TData>;
  readonly load?: PluginPanelLoader<TData>;
}

export interface UpstreamWebPluginContext<TRegistration = unknown> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface WebPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamWebPluginContext<TUpstreamRegistration> {
  readonly registerPanel: <TData = undefined>(registration: PluginPanelRegistration<TData>) => void;
}
