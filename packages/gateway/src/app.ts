import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';

import { AGENT_SETUP_ROUTE_PATH, agentSetupPublicRoutes } from './control-plane/agent-setup.ts';
import { controlPlaneRoutes } from './control-plane/routes.ts';
import type { PipelineRuntimeBindings } from './data-plane/pipelines/common/facts.ts';
import { mountDataPlane } from './data-plane/routes.ts';
import { type AuthVars, authMiddleware } from './middleware/auth.ts';
import { internalErrorResponse } from './middleware/internal-error-response.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export interface CreateAppOptions {
  readonly plugins: readonly UpstreamPlugin[];
  readonly resolvePipelineBindings?: (c: Context) => PipelineRuntimeBindings;
}

// `createApp` builds the Hono instance as a single chained expression so its
// inferred return type carries the full path/method map Hono RPC needs —
// apps/web consumes the exported AppType as the generic of `hc<AppType>()`.
// The data plane is mounted imperatively after the chain because apps/web
// reaches /v1/chat/completions etc. by plain fetch, not through the RPC client.
export const createApp = (options: CreateAppOptions) => {
  const honoApp = new Hono<{ Variables: AuthVars }>()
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

  mountDataPlane(honoApp, options);
  return honoApp;
};

export type AppType = ReturnType<typeof createApp>;
