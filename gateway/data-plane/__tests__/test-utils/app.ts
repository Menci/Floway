import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';

import { mountDataPlane } from '../../src/routes.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { type AuthVars, controlPlaneAuthMiddleware, internalErrorResponse } from '@floway-dev/gateway-runtime';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { installMockUpstreamRegistrations } from '@floway-dev/upstream/testing';

export * from '@floway-dev/gateway-runtime/testing';

const createDataPlaneTestApp = () => {
  // `mountDataPlane` compiles every `dispatch-upstream` branch eagerly from
  // `upstreamRegistry`; seed the pure mock registrations before mounting.
  installMockUpstreamRegistrations();
  const honoApp = new Hono<{ Variables: AuthVars }>()
    .onError((error, c) => error instanceof HTTPException
      ? c.json({ error: error.message }, error.status)
      : internalErrorResponse(error, c))
    .use('*', logger())
    .use('*', cors());
  mountDataPlane(honoApp);
  honoApp.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return honoApp;
};

const harness = createAppTestHarness({
  app: createDataPlaneTestApp(),
  refreshUpstreamModels: refreshModels,
});

export const { app, requestApp, requestAppWithWarmModels, setupAppTest, warmModelsForTest } = harness;
