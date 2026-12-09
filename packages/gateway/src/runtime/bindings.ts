import type { DumpBroker } from '../dump/broker.ts';
import type { DumpStore } from '../dump/store-contract.ts';
import type { Repo } from '../repo/types.ts';
import type { FileStore, ImageCacheStore, ImageProcessor } from '@floway-dev/platform';

// Platform-provided singletons resolved per host/request and injected into
// gateway routes. Kept under `runtime/` so host entrypoints and `app.ts`
// never import deep `data-plane/pipelines/**` internals.
export interface GatewayRuntimeBindings {
  readonly repo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly imageCacheStore: ImageCacheStore;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly fileStore: FileStore;
}
