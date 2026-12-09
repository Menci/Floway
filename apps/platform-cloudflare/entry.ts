import type { ExecutionContext } from 'hono';

import { bootstrapCloudflarePlatform, type CloudflareEnv } from './src/bootstrap.ts';
import { resolveScheduledRuntimeLocation } from './src/runtime-location.ts';
import {
  createApp,
  initBackgroundSchedulerResolver,
  initRepo,
  runScheduledMaintenance,
  SqlRepo,
  type PipelineRuntimeBindings,
} from '@floway-dev/gateway';
import { azureUpstreamPlugin } from '@floway-dev/upstream-azure';
import { chatgptUpstreamPlugin } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamPlugin } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamPlugin } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamPlugin } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamPlugin } from '@floway-dev/upstream-ollama';
import { vertexUpstreamPlugin } from '@floway-dev/upstream-vertex';

// Re-exported here because the current binding and the rename migration's
// target resolve the class by its Worker-module export name.
export { ExecutionDO } from './src/execution-do.ts';

initBackgroundSchedulerResolver(c => promise => c.executionCtx.waitUntil(promise));

const requestPipelineBindings = new WeakMap<Request, PipelineRuntimeBindings>();

const app = createApp({
  plugins: [
    azureUpstreamPlugin,
    chatgptUpstreamPlugin,
    claudeCodeUpstreamPlugin,
    copilotUpstreamPlugin,
    customUpstreamPlugin,
    kimiCodeUpstreamPlugin,
    ollamaUpstreamPlugin,
    vertexUpstreamPlugin,
  ],
  resolvePipelineBindings: c => {
    const bindings = requestPipelineBindings.get(c.req.raw);
    if (bindings === undefined) throw new Error('Missing Cloudflare per-request pipeline bindings');
    return bindings;
  },
});

export default {
  fetch(req: Request, env: CloudflareEnv, ctx: ExecutionContext) {
    const platform = bootstrapCloudflarePlatform(env);
    const repo = new SqlRepo(platform.db, platform.fileStore);
    initRepo(repo);
    requestPipelineBindings.set(req, {
      repo,
      imageProcessor: platform.imageProcessor,
      imageCacheStore: platform.imageCacheStore,
      dumpStore: platform.dumpStore,
      dumpBroker: platform.dumpBroker,
      fileStore: platform.fileStore,
    });
    return app.fetch(req, env, ctx);
  },
  scheduled(_controller: unknown, env: CloudflareEnv, ctx: ExecutionContext) {
    const { db, fileStore } = bootstrapCloudflarePlatform(env);
    initRepo(new SqlRepo(db, fileStore));
    ctx.waitUntil(
      resolveScheduledRuntimeLocation().then(runtimeLocation =>
        runScheduledMaintenance(runtimeLocation, promise => ctx.waitUntil(promise))),
    );
  },
};
