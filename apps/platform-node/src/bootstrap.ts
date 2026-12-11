import { EventTargetChannelBroker } from './event-target-channel-broker.ts';
import { createNodeExternalResourceFetcher } from './external-resource-fetcher.ts';
import { nodeFetch } from './fetch.ts';
import { FsFileStore } from './fs-file-store.ts';
import { nodeHttpContentDecoders } from './http-content-decoders.ts';
import { createNodeSqliteDatabase } from './node-sqlite-database.ts';
import { createSharpImageProcessor } from './sharp-image-processor.ts';
import { nodeSocketDial } from './socket-dial.ts';
import { SqliteImageCacheStore } from './sqlite-image-cache-store.ts';
import { timingSafeEqual } from './timing-safe-equal.ts';
import { FileDumpStore, initDumpBroker, initDumpStore } from '@floway-dev/gateway';
import { dumpCodec } from '@floway-dev/gateway/dump-codec';
import type { DumpMetadata } from '@floway-dev/gateway/dump-types';
import {
  getEnvOptional,
  IMAGE_CACHE_POLICY,
  initEnv,
  initExternalResourceFetcher,
  initFetch,
  initFileStore,
  initImageCacheStore,
  initImageProcessor,
  initRuntimeKind,
  initSocketDial,
  initTimingSafeEqual,
  type ChannelBroker,
  type ExternalResourceFetcher,
  type FileStore,
  type ImageCacheStore,
  type ImageProcessor,
  type SqlDatabase,
} from '@floway-dev/platform';

export interface NodePlatformRuntime {
  readonly db: SqlDatabase;
  readonly fileStore: FileStore;
  readonly imageCacheStore: ImageCacheStore;
  readonly imageProcessor: ImageProcessor;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly dumpStore: FileDumpStore;
  readonly dumpBroker: ChannelBroker<DumpMetadata>;
}

export const bootstrapNodePlatform = (): NodePlatformRuntime => {
  initEnv(name => process.env[name]);
  initRuntimeKind('node');
  initTimingSafeEqual(timingSafeEqual);
  const externalResourceFetcher = createNodeExternalResourceFetcher();
  initExternalResourceFetcher(externalResourceFetcher);
  initFetch(nodeFetch, nodeHttpContentDecoders);

  const filesDir = getEnvOptional('FLOWAY_FILES_DIR', './data/files');
  const dbPath = getEnvOptional('FLOWAY_DB_PATH', './data/floway.db');

  const fileStore = new FsFileStore(filesDir);
  initFileStore(fileStore);
  initSocketDial(nodeSocketDial);
  const db = createNodeSqliteDatabase(dbPath);
  const imageCacheStore = new SqliteImageCacheStore(db, IMAGE_CACHE_POLICY);
  initImageCacheStore(imageCacheStore);
  const imageProcessor = createSharpImageProcessor(imageCacheStore);
  initImageProcessor(imageProcessor);
  const dumpStore = new FileDumpStore(db, fileStore);
  initDumpStore(dumpStore);
  const dumpBroker = new EventTargetChannelBroker<DumpMetadata>(dumpCodec);
  initDumpBroker(dumpBroker);
  return {
    db,
    fileStore,
    imageCacheStore,
    imageProcessor,
    externalResourceFetcher,
    dumpStore,
    dumpBroker,
  };
};
