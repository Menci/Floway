import { EventTargetChannelBroker } from './event-target-channel-broker.ts';
import { createNodeExternalResourceFetcher } from './external-resource-fetcher.ts';
import { nodeFetch } from './fetch.ts';
import { FsFileStore } from './fs-file-store.ts';
import { nodeHttpContentDecoders } from './http-content-decoders.ts';
import { nodeHttpContentEncoders } from './http-content-encoders.ts';
import { createNodeSqliteDatabase } from './node-sqlite-database.ts';
import { createSharpImageProcessor } from './sharp-image-processor.ts';
import { nodeSocketDial } from './socket-dial.ts';
import { SqliteImageCacheStore } from './sqlite-image-cache-store.ts';
import { timingSafeEqual } from './timing-safe-equal.ts';
import type { DumpMetadata } from '@floway-dev/gateway-contracts';
import { dumpCodec, FileDumpStore, initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import {
  getEnvOptional,
  IMAGE_CACHE_POLICY,
  initEnv,
  initExternalResourceFetcher,
  initFetch,
  initHttpContentEncoders,
  initFileStore,
  initImageCacheStore,
  initRuntimeKind,
  initSocketDial,
  initTimingSafeEqual,
} from '@floway-dev/platform';

export const bootstrapNodePlatform = () => {
  initEnv(name => process.env[name]);
  initRuntimeKind('node');
  initTimingSafeEqual(timingSafeEqual);
  const externalResourceFetcher = createNodeExternalResourceFetcher();
  initExternalResourceFetcher(externalResourceFetcher);
  initFetch(nodeFetch, nodeHttpContentDecoders);
  initHttpContentEncoders(nodeHttpContentEncoders);

  const filesDir = getEnvOptional('FLOWAY_FILES_DIR', './data/files');
  const dbPath = getEnvOptional('FLOWAY_DB_PATH', './data/floway.db');

  const fileStore = new FsFileStore(filesDir);
  initFileStore(fileStore);
  initSocketDial(nodeSocketDial);
  const db = createNodeSqliteDatabase(dbPath);
  const imageCacheStore = new SqliteImageCacheStore(db, IMAGE_CACHE_POLICY);
  initImageCacheStore(imageCacheStore);
  const imageProcessor = createSharpImageProcessor(imageCacheStore);
  const dumpStore = new FileDumpStore(db, fileStore);
  initDumpStore(dumpStore);
  const dumpBroker = new EventTargetChannelBroker<DumpMetadata>(dumpCodec);
  initDumpBroker(dumpBroker);
  return {
    db,
    filesDir,
    fileStore,
    imageProcessor,
    externalResourceFetcher,
    dumpStore,
    dumpBroker,
  };
};
