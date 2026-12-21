import { DurableObjectChannelBroker, type ExecutionDurableObjectNamespace } from './durable-object-channel-broker.ts';
import { createCloudflareExternalResourceFetcher } from './external-resource-fetcher.ts';
import { cloudflareFetch } from './fetch.ts';
import { cloudflareHttpContentDecoders } from './http-content-decoders.ts';
import { cloudflareHttpContentEncoders } from './http-content-encoders.ts';
import { createCloudflareImageProcessor, type ImagesBinding } from './image-processor.ts';
import { KvImageCacheStore, type KvNamespace } from './kv-image-cache-store.ts';
import type { AssetsFetcher } from './plugin-sdk-assets.ts';
import { R2FileStore, type R2BucketLike } from './r2-file-store.ts';
import { cloudflareSocketDial } from './socket-dial.ts';
import { timingSafeEqual } from './timing-safe-equal.ts';
import type { DumpMetadata } from '@floway-dev/gateway-contracts';
import { dumpCodec, FileDumpStore, initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import {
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
  type SqlDatabase,
} from '@floway-dev/platform';

export interface CloudflareEnv {
  DB: SqlDatabase;
  FILES: R2BucketLike;
  IMAGES: ImagesBinding;
  KV: KvNamespace;
  EXECUTION_DO: ExecutionDurableObjectNamespace;
  ASSETS?: AssetsFetcher;
  [key: string]: unknown;
}

// All five required bindings are load-bearing: D1 holds config and metrics, R2
// stores file-backed response payloads and dump bodies, Images re-encodes images,
// KV memoises the results, and EXECUTION_DO hosts WebSocket fan-out for live dump
// streams. Any missing required binding means wrangler.jsonc drifted from the code,
// so initialization fails fast before an absent binding triggers a mid-request 503.
// `ASSETS` remains optional for test harnesses that omit static assets; in
// production it serves the SPA shell fallback and bundled plugin SDK files.
const REQUIRED_BINDINGS = ['DB', 'FILES', 'IMAGES', 'KV', 'EXECUTION_DO'] as const;

const cloudflareExternalResourceFetcher = createCloudflareExternalResourceFetcher();

export const initCloudflareStaticPlatform = (): void => {
  initRuntimeKind('cloudflare');
  initTimingSafeEqual(timingSafeEqual);
  initExternalResourceFetcher(cloudflareExternalResourceFetcher);
  initFetch(cloudflareFetch, {
    decoders: cloudflareHttpContentDecoders,
    webSocketFetch: cloudflareFetch,
  });
  initHttpContentEncoders(cloudflareHttpContentEncoders, (bytes, init) => {
    // Workers otherwise compresses the body again according to Content-Encoding.
    // https://developers.cloudflare.com/workers/runtime-apis/response/#the-encodebody-option
    const responseInit = { ...init, encodeBody: 'manual' as const };
    return new Response(bytes, responseInit);
  });
  initSocketDial(cloudflareSocketDial);
};

export const createCloudflareRequestRuntime = (env: CloudflareEnv) => {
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
  const fileStore = new R2FileStore(env.FILES);
  initFileStore(fileStore);
  const imageCacheStore = new KvImageCacheStore(env.KV, IMAGE_CACHE_POLICY);
  initImageCacheStore(imageCacheStore);
  const imageProcessor = createCloudflareImageProcessor(env.IMAGES, imageCacheStore);
  const dumpStore = new FileDumpStore(env.DB, fileStore);
  initDumpStore(dumpStore);
  const dumpBroker = new DurableObjectChannelBroker<DumpMetadata>(env.EXECUTION_DO, dumpCodec);
  initDumpBroker(dumpBroker);
  return {
    db: env.DB,
    fileStore,
    imageProcessor,
    externalResourceFetcher: cloudflareExternalResourceFetcher,
    dumpStore,
    dumpBroker,
  };
};
