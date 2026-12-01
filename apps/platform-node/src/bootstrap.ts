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
import { FileDumpStore, initDumpBroker, initDumpStore, initUpstreamPlugins } from '@floway-dev/gateway';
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
  type SqlDatabase,
} from '@floway-dev/platform';
import { azurePlugin } from '@floway-dev/upstream-azure';
import { createChatGPTPlugin } from '@floway-dev/upstream-chatgpt';
import { createClaudeCodePlugin } from '@floway-dev/upstream-claude-code';
import { createCopilotPlugin } from '@floway-dev/upstream-copilot';
import { customPlugin } from '@floway-dev/upstream-custom';
import { createKimiCodePlugin } from '@floway-dev/upstream-kimi-code';
import { createOllamaPlugin } from '@floway-dev/upstream-ollama';

export const bootstrapNodePlatform = (): { db: SqlDatabase } => {
  initEnv(name => process.env[name]);
  initRuntimeKind('node');
  initTimingSafeEqual(timingSafeEqual);
  initExternalResourceFetcher(createNodeExternalResourceFetcher());
  initFetch(nodeFetch, nodeHttpContentDecoders);

  const filesDir = getEnvOptional('FLOWAY_FILES_DIR', './data/files');
  const dbPath = getEnvOptional('FLOWAY_DB_PATH', './data/floway.db');

  const files = new FsFileStore(filesDir);
  initFileStore(files);
  initSocketDial(nodeSocketDial);
  const db = createNodeSqliteDatabase(dbPath);
  initImageCacheStore(new SqliteImageCacheStore(db, IMAGE_CACHE_POLICY));
  initImageProcessor(createSharpImageProcessor());
  initDumpStore(new FileDumpStore(db, files));
  initDumpBroker(new EventTargetChannelBroker<DumpMetadata>(dumpCodec));
  initUpstreamPlugins([
    customPlugin,
    azurePlugin,
    createOllamaPlugin(),
    createKimiCodePlugin(),
    createClaudeCodePlugin(),
    createChatGPTPlugin(),
    createCopilotPlugin(),
  ]);
  return { db };
};
