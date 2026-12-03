import type { ExecutionContext } from 'hono';

import { bootstrapCloudflarePlatform, type CloudflareEnv } from './bootstrap.ts';
import {
  createApp,
  initBackgroundSchedulerResolver,
  initRepo,
  runScheduledMaintenance,
  SqlRepo,
  type DataPlaneRuntime,
} from '@floway-dev/gateway';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';
import { azureUpstreamPlugin } from '@floway-dev/upstream-azure';
import { chatgptUpstreamPlugin } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamPlugin } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamPlugin } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamPlugin } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamPlugin } from '@floway-dev/upstream-ollama';

export const cloudflareUpstreamPlugins: ReadonlyMap<UpstreamKind, UpstreamPlugin> = new Map<UpstreamKind, UpstreamPlugin>([
  ['custom', customUpstreamPlugin],
  ['azure', azureUpstreamPlugin],
  ['ollama', ollamaUpstreamPlugin],
  ['kimi-code', kimiCodeUpstreamPlugin],
  ['copilot', copilotUpstreamPlugin],
  ['chatgpt', chatgptUpstreamPlugin],
  ['claude-code', claudeCodeUpstreamPlugin],
]);

const DATA_PLANE_RUNTIME = Symbol('floway.cloudflare.dataPlaneRuntime');

interface CloudflareRequestEnv {
  readonly [DATA_PLANE_RUNTIME]: DataPlaneRuntime;
}

export interface CreateCloudflareWorkerOptions {
  readonly plugins?: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly bootstrap?: typeof bootstrapCloudflarePlatform;
  readonly createRepo?: (db: CloudflareEnv['DB']) => DataPlaneRuntime['repo'];
  readonly createGatewayApp?: typeof createApp;
}

export const createCloudflareWorker = (options?: CreateCloudflareWorkerOptions) => {
  const plugins = options?.plugins ?? cloudflareUpstreamPlugins;
  const bootstrap = options?.bootstrap ?? bootstrapCloudflarePlatform;
  const createRepo = options?.createRepo ?? (db => new SqlRepo(db));
  const createGatewayApp = options?.createGatewayApp ?? createApp;

  initBackgroundSchedulerResolver(c => promise => c.executionCtx.waitUntil(promise));

  // Build the Hono app once per Worker isolate so compiled pipeline entries
  // and Hono routes are reused across requests while each fetch binds an
  // isolated per-request DataPlaneRuntime on Hono's per-request `c.env`.
  const app = createGatewayApp({
    plugins,
    resolveRuntime: c => {
      const bindings = c.env as Partial<CloudflareRequestEnv> | undefined;
      const runtime = bindings?.[DATA_PLANE_RUNTIME];
      if (runtime === undefined) {
        throw new Error('Cloudflare data-plane runtime missing from request context');
      }
      return runtime;
    },
  });

  return {
    app,
    fetch(req: Request, env: CloudflareEnv, ctx: ExecutionContext) {
      const { db, imageProcessor } = bootstrap(env);
      const repo = createRepo(db);
      initRepo(repo);
      const runtime: DataPlaneRuntime = {
        repo,
        waitUntil: promise => ctx.waitUntil(promise),
        imageProcessor,
      };
      const requestEnv: CloudflareRequestEnv = {
        [DATA_PLANE_RUNTIME]: runtime,
      };
      return app.fetch(req, requestEnv, ctx);
    },
    scheduled(_controller: unknown, env: CloudflareEnv, ctx: ExecutionContext) {
      const { db } = bootstrap(env);
      initRepo(createRepo(db));
      ctx.waitUntil(runScheduledMaintenance(null, promise => ctx.waitUntil(promise)));
    },
  };
};
