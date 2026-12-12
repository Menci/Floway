import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { logger } from 'hono/logger';

import '@floway-dev/upstream-azure';
import '@floway-dev/upstream-chatgpt';
import '@floway-dev/upstream-claude-code';
import '@floway-dev/upstream-custom';
import '@floway-dev/upstream-kimi-code';
import '@floway-dev/upstream-ollama';
import '@floway-dev/upstream-vertex';
import { mountDataPlane } from '../../src/routes.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { type AuthVars, authMiddleware, internalErrorResponse } from '@floway-dev/gateway-runtime';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { clearInProcessCopilotTokenCache } from '@floway-dev/upstream-copilot';

export * from '@floway-dev/gateway-runtime/testing';

const createDataPlaneTestApp = () => {
  const honoApp = new Hono<{ Variables: AuthVars }>()
    .onError((error, c) => error instanceof HTTPException
      ? c.json({ error: error.message }, error.status)
      : internalErrorResponse(error, c))
    .use('*', logger())
    .use('*', cors())
    .use('*', authMiddleware);
  mountDataPlane(honoApp);
  return honoApp;
};

const harness = createAppTestHarness({
  app: createDataPlaneTestApp(),
  onReset: clearInProcessCopilotTokenCache,
  refreshUpstreamModels: refreshModels,
});

export const { app, requestApp, requestAppWithWarmModels, setupAppTest, warmModelsForTest } = harness;
