import { serve, upgradeWebSocket } from '@hono/node-server';
import { WebSocketServer } from 'ws';

import { bootstrapNodePlatform } from './src/bootstrap.ts';
import { applyMigrations } from './src/migrate.ts';
import { startScheduledMaintenance } from './src/scheduled-maintenance.ts';
import { createNodeFetchHandler, nodeWebDistDir } from './src/static-web.ts';
import {
  createApp,
  initBackgroundSchedulerResolver,
  initOpenAIResponsesWebSocketUpgradeResolver,
  initRepo,
  runScheduledMaintenance,
  SqlRepo,
  type PipelineRuntimeBindings,
} from '@floway-dev/gateway';
import { getEnvOptional } from '@floway-dev/platform';
import { azureUpstreamPlugin } from '@floway-dev/upstream-azure';
import { chatgptUpstreamPlugin } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamPlugin } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamPlugin } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamPlugin } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamPlugin } from '@floway-dev/upstream-ollama';
import { vertexUpstreamPlugin } from '@floway-dev/upstream-vertex';

// In Node we don't have Workers' executionCtx.waitUntil — there's no request
// lifecycle to attach background work to — so the resolver fire-and-forgets
// the promise. Logging the rejection here is the only signal we get; without
// it a swallowed background failure would be silent.
initBackgroundSchedulerResolver(_c => promise => {
  promise.catch(err => console.error('[background]', err));
});

initOpenAIResponsesWebSocketUpgradeResolver((c, events) =>
  upgradeWebSocket(c, events, { onError: err => console.error('[websocket]', err) }));

const platform = bootstrapNodePlatform();
const port = Number(getEnvOptional('PORT', '8788'));
const scheduledRuntimeLocation = getEnvOptional('RUNTIME_LOCATION', 'LOCAL').toUpperCase() || 'LOCAL';
const hostname = getEnvOptional('HOST', '127.0.0.1');

// Passwordless admin login is a dev-only shortcut (empty ADMIN_KEY on a
// local instance grants seed-admin access). Refuse to boot the Node
// target under NODE_ENV=production without ADMIN_KEY so misconfiguration
// surfaces at start, not at first login. The Cloudflare side gates the
// same combination per-request via isProductionRequest.
if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_KEY) {
  console.error('FATAL: NODE_ENV=production requires ADMIN_KEY. Passwordless admin login is only allowed on dev instances.');
  process.exit(1);
}

await applyMigrations(platform.db);
const repo = new SqlRepo(platform.db, platform.fileStore);
initRepo(repo);

const pipelineBindings: PipelineRuntimeBindings = {
  repo,
  imageProcessor: platform.imageProcessor,
  imageCacheStore: platform.imageCacheStore,
  dumpStore: platform.dumpStore,
  dumpBroker: platform.dumpBroker,
  fileStore: platform.fileStore,
};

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
  resolvePipelineBindings: () => pipelineBindings,
});

const fetch = createNodeFetchHandler(app.fetch, { distDir: nodeWebDistDir() });

const scheduleBackground = (promise: Promise<unknown>): void => {
  promise.catch(err => console.error('[scheduled-maintenance background]', err));
};
startScheduledMaintenance(() => runScheduledMaintenance(scheduledRuntimeLocation, scheduleBackground));

serve({
  fetch,
  hostname,
  port,
  websocket: { server: new WebSocketServer({ noServer: true }) },
}, info => {
  console.log(`Floway listening on http://localhost:${info.port}`);
});
