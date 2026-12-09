import type { DumpBroker } from '../dump/broker.ts';
import type { DumpStore } from '../dump/store-contract.ts';
import type { Repo } from '../repo/types.ts';
import type { FileStore, ImageCacheStore, ImageProcessor } from '@floway-dev/platform';

// Platform-provided runtime singletons resolved per host/request and injected
// into gateway routes. Placed under `runtime/` so host entrypoints and `app.ts`
// depend solely on the gateway runtime boundary.
export interface GatewayRuntimeBindings {
  readonly repo: Repo;
  readonly imageProcessor: ImageProcessor;
  readonly imageCacheStore: ImageCacheStore;
  readonly dumpStore: DumpStore;
  readonly dumpBroker: DumpBroker;
  readonly fileStore: FileStore;
}
