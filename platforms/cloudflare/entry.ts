import type { ExecutionContext } from 'hono';

import {
  createCloudflareRequestRuntime,
  initCloudflareStaticPlatform,
  type CloudflareEnv,
} from './src/bootstrap.ts';
import { createCloudflarePluginSdkAssetStore } from './src/plugin-sdk-assets.ts';
import { createSvalPluginServerLoader } from './src/plugin-sval-loader.ts';
import { resolveScheduledRuntimeLocation } from './src/runtime-location.ts';
import { serveCloudflareSpaFallback } from './src/spa-fallback.ts';
import { upgradeCloudflareWebSocket } from './src/websocket.ts';
import { createApp } from '@floway-dev/gateway';
import {
  createPluginScheduledJobExecutor,
  initPluginServerLoader,
} from '@floway-dev/gateway-plugins';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import {
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  initWebSocketUpgradeResolver,
  type GatewayRuntimeBindings,
} from '@floway-dev/gateway-runtime';
import { runScheduledMaintenance } from '@floway-dev/gateway-scheduled';

// Re-exported here because the current binding and the rename migration's
// target resolve the class by its Worker-module export name.
export { ExecutionDO } from './src/execution-do.ts';

initCloudflareStaticPlatform();
initPluginServerLoader(createSvalPluginServerLoader());
initBackgroundSchedulerResolver(c => promise => c.executionCtx.waitUntil(promise));
initWebSocketUpgradeResolver(upgradeCloudflareWebSocket);

const requestRuntimeBindings = new WeakMap<Request, GatewayRuntimeBindings>();
initGatewayRuntimeBindingsResolver(c => {
  const bindings = requestRuntimeBindings.get(c.req.raw);
  if (bindings === undefined) throw new Error('Missing Cloudflare per-request runtime bindings');
  return bindings;
});

// Lazy post-auth kind-scoped activation with bounded LRU caches keeps Workers
// isolates well within the 128 MB per-isolate memory limit.
// https://developers.cloudflare.com/workers/platform/limits/#memory
const { app, pluginManager, scheduledJobsRegistry } = createApp({
  pluginManagerOptions: {
    activationMode: 'lazy',
    maxActiveServerPlugins: 3,
    maxCachedWebAssetPlugins: 16,
  },
});

export default {
  async fetch(req: Request, env: CloudflareEnv, ctx: ExecutionContext) {
    const spaResponse = await serveCloudflareSpaFallback(req, env.ASSETS);
    if (spaResponse !== null) return spaResponse;

    const platform = createCloudflareRequestRuntime(env);
    const repo = new SqlRepo(platform.db, platform.fileStore);
    initRepo(repo);
    requestRuntimeBindings.set(req, {
      repo,
      fileStore: platform.fileStore,
      imageProcessor: platform.imageProcessor,
      externalResourceFetcher: platform.externalResourceFetcher,
      dumpStore: platform.dumpStore,
      dumpBroker: platform.dumpBroker,
      ...(env.ASSETS !== undefined ? { pluginSdkAssets: createCloudflarePluginSdkAssetStore(env.ASSETS) } : {}),
    });
    return await app.fetch(req, env, ctx);
  },
  scheduled(_controller: unknown, env: CloudflareEnv, ctx: ExecutionContext) {
    const { db, fileStore } = createCloudflareRequestRuntime(env);
    const repo = new SqlRepo(db, fileStore);
    initRepo(repo);
    const withUpstreamKind = <T>(kind: string, fn: () => Promise<T>): Promise<T> =>
      pluginManager.withPluginLease({ upstreams: [kind] }, () => ({ repo, fileStore }), fn);
    const runPluginScheduledJob = createPluginScheduledJobExecutor(
      pluginManager,
      scheduledJobsRegistry,
      () => ({ repo, fileStore }),
    );
    ctx.waitUntil((async () => {
      const runtimeLocation = await resolveScheduledRuntimeLocation();
      await runScheduledMaintenance(runtimeLocation, promise => ctx.waitUntil(promise), {
        withUpstreamKind,
        runPluginScheduledJob,
      });
    })());
  },
};
