import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bootstrapNodePlatform } from './src/bootstrap.ts';
import { createNodeHttpServer, upgradeNodeWebSocket } from './src/http-server.ts';
import { applyMigrations } from './src/migrate.ts';
import { createNodePluginSdkAssetStore, nodePluginSdkDistDir } from './src/plugin-sdk-assets.ts';
import { createNodePluginServerLoader } from './src/plugin-server-loader.ts';
import { startScheduledMaintenance } from './src/scheduled-maintenance.ts';
import { createNodeFetchHandler, nodeWebDistDir } from './src/static-web.ts';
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
import { getEnvOptional } from '@floway-dev/platform';

// In Node we don't have Workers' executionCtx.waitUntil — there's no request
// lifecycle to attach background work to — so the resolver fire-and-forgets
// the promise. Logging the rejection here is the only signal we get; without
// it a swallowed background failure would be silent.
initBackgroundSchedulerResolver(_c => promise => {
  promise.catch(err => console.error('[background]', err));
});

initWebSocketUpgradeResolver(upgradeNodeWebSocket);

const platform = bootstrapNodePlatform();
const port = Number(getEnvOptional('PORT', '8788'));
const scheduledRuntimeLocation = getEnvOptional('RUNTIME_LOCATION', 'LOCAL').toUpperCase() || 'LOCAL';
const hostname = getEnvOptional('HOST', '127.0.0.1');

// Passwordless admin auth is a dev-only shortcut (empty ADMIN_KEY on a
// local instance grants seed-admin access via POST /auth/login or
// x-floway-admin-key). Fail at Node startup so a missing production
// ADMIN_KEY surfaces at boot before the first admin auth request;
// Cloudflare enforces the same guard per-request in
// resolveAuthenticatedAdminKey.
if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_KEY) {
  console.error('FATAL: NODE_ENV=production requires ADMIN_KEY. Passwordless admin login is only allowed on dev instances.');
  process.exit(1);
}

await applyMigrations(platform.db);
const repo = new SqlRepo(platform.db, platform.fileStore);
initRepo(repo);

const runtimeBindings: GatewayRuntimeBindings = {
  repo,
  fileStore: platform.fileStore,
  imageProcessor: platform.imageProcessor,
  externalResourceFetcher: platform.externalResourceFetcher,
  dumpStore: platform.dumpStore,
  dumpBroker: platform.dumpBroker,
  pluginSdkAssets: createNodePluginSdkAssetStore(nodePluginSdkDistDir()),
};
initGatewayRuntimeBindingsResolver(() => runtimeBindings);

const pluginCacheDir = mkdtempSync(join(tmpdir(), 'floway-plugins-'));
const cleanupPluginCache = (): void => {
  rmSync(pluginCacheDir, { recursive: true, force: true });
};
process.once('exit', cleanupPluginCache);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    cleanupPluginCache();
    process.kill(process.pid, signal);
  });
}
initPluginServerLoader(createNodePluginServerLoader(pluginCacheDir));

const { app, pluginManager, scheduledJobsRegistry } = createApp();
await pluginManager.loadAllEnabled(repo, platform.fileStore);

const fetch = createNodeFetchHandler(app.fetch, { distDir: nodeWebDistDir() });

const scheduleBackground = (promise: Promise<unknown>): void => {
  promise.catch(err => console.error('[scheduled-maintenance background]', err));
};
const runPluginScheduledJob = createPluginScheduledJobExecutor(
  pluginManager,
  scheduledJobsRegistry,
  () => ({ repo, fileStore: platform.fileStore }),
);
startScheduledMaintenance(() => runScheduledMaintenance(scheduledRuntimeLocation, scheduleBackground, {
  runPluginScheduledJob,
}));

const server = createNodeHttpServer({ fetch, hostname });
server.listen(port, hostname, () => {
  const address = server.address();
  const listeningPort = address && typeof address !== 'string' ? address.port : port;
  console.log(`Floway listening on http://localhost:${listeningPort}`);
});
