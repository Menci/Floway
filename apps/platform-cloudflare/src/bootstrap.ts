import { DurableObjectChannelBroker, type ExecutionDurableObjectNamespace } from './durable-object-channel-broker.ts';
import { createCloudflareExternalResourceFetcher } from './external-resource-fetcher.ts';
import { cloudflareFetch } from './fetch.ts';
import { cloudflareHttpContentDecoders } from './http-content-decoders.ts';
import { createCloudflareImageProcessor, type ImagesBinding } from './image-processor.ts';
import { KvImageCacheStore, type KvNamespace } from './kv-image-cache-store.ts';
import { R2FileStore, type R2BucketLike } from './r2-file-store.ts';
import { cloudflareSocketDial } from './socket-dial.ts';
import { timingSafeEqual } from './timing-safe-equal.ts';
import { FileDumpStore, initDumpBroker, initDumpStore } from '@floway-dev/gateway';
import { dumpCodec } from '@floway-dev/gateway/dump-codec';
import type { DumpMetadata } from '@floway-dev/gateway/dump-types';
import {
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

export interface CloudflareEnv {
  DB: SqlDatabase;
  FILES: R2BucketLike;
  IMAGES: ImagesBinding;
  KV: KvNamespace;
  EXECUTION_DO: ExecutionDurableObjectNamespace;
  [key: string]: unknown;
}

export interface CloudflarePlatformRuntime {
  readonly db: SqlDatabase;
  readonly fileStore: FileStore;
  readonly imageCacheStore: ImageCacheStore;
  readonly imageProcessor: ImageProcessor;
  readonly externalResourceFetcher: ExternalResourceFetcher;
  readonly dumpStore: FileDumpStore;
  readonly dumpBroker: ChannelBroker<DumpMetadata>;
}

// Every binding declared on `CloudflareEnv` is load-bearing — D1 holds all
// config and telemetry, R2 stores file-backed response payloads and dump bodies,
// Images re-encodes images, KV memoises the results, and EXECUTION_DO hosts
// WebSocket fan-out for live dump streams. A missing binding means
// wrangler.jsonc drifted from the code, so we refuse to initialise rather
// than 503 on first use of the absent binding.
const REQUIRED_BINDINGS = ['DB', 'FILES', 'IMAGES', 'KV', 'EXECUTION_DO'] as const;

export const bootstrapCloudflarePlatform = (env: CloudflareEnv): CloudflarePlatformRuntime => {
  const missing = REQUIRED_BINDINGS.filter(name => env[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Missing required Cloudflare bindings: ${missing.join(', ')}. `
      + 'Declare them in wrangler.jsonc; see wrangler.example.jsonc.',
    );
  }

  initEnv(name => {
    const value = env[name];
    if (typeof value !== 'string') return undefined;
    return value;
  });
  initRuntimeKind('cloudflare');
  initTimingSafeEqual(timingSafeEqual);
  const externalResourceFetcher = createCloudflareExternalResourceFetcher();
  initExternalResourceFetcher(externalResourceFetcher);
  initFetch(cloudflareFetch, cloudflareHttpContentDecoders);
  const fileStore = new R2FileStore(env.FILES);
  initFileStore(fileStore);
  const imageCacheStore = new KvImageCacheStore(env.KV, IMAGE_CACHE_POLICY);
  initImageCacheStore(imageCacheStore);
  const imageProcessor = createCloudflareImageProcessor(env.IMAGES, imageCacheStore);
  initImageProcessor(imageProcessor);
  initSocketDial(cloudflareSocketDial);
  const dumpStore = new FileDumpStore(env.DB, fileStore);
  initDumpStore(dumpStore);
  const dumpBroker = new DurableObjectChannelBroker<DumpMetadata>(env.EXECUTION_DO, dumpCodec);
  initDumpBroker(dumpBroker);
  return {
    db: env.DB,
    fileStore,
    imageCacheStore,
    imageProcessor,
    externalResourceFetcher,
    dumpStore,
    dumpBroker,
  };
};
