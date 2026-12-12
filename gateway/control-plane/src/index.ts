import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';

import { AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes } from './agent-setup.ts';
import { controlPlaneRoutes } from './routes.ts';
import { type AuthVars, authMiddleware, internalErrorResponse } from '@floway-dev/gateway-runtime';

// Builds the control-plane Hono instance as a single chained expression so its
// inferred return type carries the full path/method map Hono RPC needs without
// pulling the data plane into frontend type checking.
export const createControlPlaneApp = () =>
  new Hono<{ Variables: AuthVars }>()
    .onError((error, c) => error instanceof HTTPException
      ? c.json({ error: error.message }, error.status)
      : internalErrorResponse(error, c))
    // The public Agent Setup script endpoints reveal the selected API key as
    // executable source to an unauthenticated machine on purpose. They are mounted
    // here, structurally ahead of the logger / CORS / auth middleware below, so no
    // per-path bypass is needed in any of those layers and a lease token never
    // reaches a log line. The package seals every failure on these routes itself.
    .route(AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes)
    .use('*', logger())
    .use('*', cors())
    .use('*', authMiddleware)
    .route('/', controlPlaneRoutes);

export type ControlPlaneAppType = ReturnType<typeof createControlPlaneApp>;

export { AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes, controlPlaneRoutes };
export { saveUpstream } from './shared/save-upstreams.ts';
export type * from './upstreams/types.ts';
