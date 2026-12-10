import type { Context } from 'hono';

import type { DumpBroker } from '../dump/broker.ts';
import type { DumpStore } from '../dump/store-contract.ts';
import type { Repo } from '../repo/types.ts';
import type { FileStore, ImageCacheStore, ImageProcessor } from '@floway-dev/platform';

// Platform-provided runtime singletons resolved per host/request and read by
// gateway data-plane hosts. Placed under `runtime/` so host entrypoints and
// `app.ts` depend solely on the gateway runtime boundary.
export interface GatewayRuntimeBindings {
  readonly repo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly imageCacheStore: ImageCacheStore;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly fileStore: FileStore;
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
