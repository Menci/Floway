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

/** Server-side context passed to an upstream plugin's `setup(ctx)` entrypoint. */
export interface UpstreamPluginContext<TRegistration> extends PluginServerContext {
  readonly registerUpstream: (registration: TRegistration) => void;
}

/** Browser-side context passed to an upstream plugin's web `setup(ctx)` entrypoint. */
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
