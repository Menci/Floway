import type { Context } from 'hono';

import type { DumpBroker, DumpStore } from '@floway-dev/gateway-dump';
import type { Repo } from '@floway-dev/gateway-repo';
import type { ExternalResourceFetcher, FileStore, ImageProcessor } from '@floway-dev/platform';

// Platform-provided runtime singletons resolved per host/request and read by
// gateway data-plane hosts. Placed under `runtime/` so host entrypoints and
// `app.ts` depend solely on the gateway runtime boundary.
export interface GatewayRuntimeBindings {
  readonly repo: Repo;
  readonly fileStore: FileStore;
  readonly imageProcessor: ImageProcessor;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
}

let _resolver: ((c: Context) => GatewayRuntimeBindings) | null = null;

export const initGatewayRuntimeBindingsResolver = (
  resolver: (c: Context) => GatewayRuntimeBindings,
): void => {
  _resolver = resolver;
};

export const gatewayRuntimeBindingsFromContext = (c: Context): GatewayRuntimeBindings => {
  if (!_resolver) throw new Error('Gateway runtime bindings resolver not initialized — call initGatewayRuntimeBindingsResolver() first');
  return _resolver(c);
};
