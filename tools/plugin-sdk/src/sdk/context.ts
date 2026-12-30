import type {
  PluginBaseContext,
  PluginFileStore,
  PluginKvStore,
  PluginServerContext,
} from '@floway-dev/gateway-plugins-shared';
import type {
  CustomModelMetadataContext as RuntimeCustomModelMetadataContext,
  CustomModelMetadataProvider as RuntimeCustomModelMetadataProvider,
} from '@floway-dev/upstream-custom-shared';

export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export interface UpstreamWebPluginContext<TRegistration> extends PluginBaseContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

export type CustomModelMetadataContext = RuntimeCustomModelMetadataContext<
  PluginKvStore,
  PluginFileStore
>;

export type CustomModelMetadataProvider = RuntimeCustomModelMetadataProvider<
  PluginKvStore,
  PluginFileStore
>;

export interface CustomModelMetadataPluginContext extends PluginServerContext {
  readonly registerCustomModelMetadata: (provider: CustomModelMetadataProvider) => void;
}
