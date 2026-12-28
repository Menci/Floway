import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';

import { AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes } from './agent-setup.ts';
import { controlPlaneOnError, createControlPlaneRoutes } from './routes.ts';
import type { TryModel } from './upstreams/trial.ts';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import type { AuthVars } from '@floway-dev/gateway-runtime';
import type {
  AnyUpstreamControlPlaneRegistration,
  UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

export { createUpstreamBlueprintBase } from './upstreams/serialize.ts';
export type { TryModel } from './upstreams/trial.ts';

// Builds the control-plane Hono instance as a single chained expression so its
// inferred return type carries the full path/method map Hono RPC needs without
// pulling the data plane into frontend type checking.
export const createControlPlaneApp = <const Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  pluginManager: PluginManager,
  tryModel: TryModel,
) =>
  new Hono<{ Variables: AuthVars }>()
    .onError(controlPlaneOnError)
    // The public Agent Setup script endpoints reveal the selected API key as
    // executable source to an unauthenticated machine on purpose. They are mounted
    // here, structurally ahead of the logger / CORS / auth middleware below, so no
    // per-path bypass is needed in any of those layers and a lease token never
    // reaches a log line. The package seals every failure on these routes itself.
    .route(AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes)
    .use('*', logger())
    .use('*', cors())
    .route('/', createControlPlaneRoutes(registry, pluginManager, tryModel));
