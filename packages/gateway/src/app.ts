import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';

import { AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes } from './control-plane/agent-setup.ts';
import { controlPlaneRoutes } from './control-plane/routes.ts';
import { mountDataPlane, type MountDataPlaneOptions } from './data-plane/routes.ts';
import { createAuthMiddleware, type AuthVars } from './middleware/auth.ts';
import { internalErrorResponse } from './middleware/internal-error-response.ts';

export type CreateAppOptions = MountDataPlaneOptions;

export const createApp = (options: CreateAppOptions) => {
  const auth = createAuthMiddleware(c => options.resolveRuntime(c).repo);

  // The chain stays a single expression so its inferred type carries the full
  // control-plane path/method map Hono RPC needs — apps/web consumes AppType as
  // the generic of `hc<AppType>()`. The data plane is mounted imperatively
  // after the chain because apps/web reaches data-plane endpoints by plain fetch.
  const instance = new Hono<{ Variables: AuthVars }>()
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
    .use('*', auth)
    .route('/', controlPlaneRoutes);

  mountDataPlane(instance, options);
  return instance;
};

export type AppType = ReturnType<typeof createApp>;
