import type {
  PluginBaseContext,
  PluginScheduledJobHandler,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

export interface UpstreamPluginContext<TRegistration = unknown> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface ServerPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamPluginContext<TUpstreamRegistration> {
  readonly registerCustomModelMetadata: (id: string, enricher: CustomModelMetadataEnricher) => void;
  readonly registerScheduledJob: (id: string, handler: PluginScheduledJobHandler) => void;
}

export interface UpstreamWebPluginContext<TRegistration = unknown> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface WebPluginContext<TUpstreamRegistration = unknown>
  extends UpstreamWebPluginContext<TUpstreamRegistration> {}
