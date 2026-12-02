import type { Hono } from 'hono';

import { mountDataPlaneHttpRoutes } from './http/routes-table.ts';
import { servePipelineHttp } from './http/serve-pipeline-http.ts';
import { mountModelsRoutes } from './models/routes.ts';
import { createOpenAIResponsesWsSession } from './pipelines/chat/openai-responses/websocket.ts';
import { createDataPlanePipelines, type DataPlanePipelines } from './pipelines/http.ts';
import { createOpenAIResponsesWebSocketHandler } from './websocket/serve-openai-responses-ws.ts';
import type { AuthVars } from '../middleware/auth.ts';
import { getRepo } from '../repo/index.ts';
import { upstreamPluginsByKind } from '../upstreams/plugins.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface MountDataPlaneOptions {
  readonly plugins?: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly imageProcessor?: ImageProcessor;
}

// Cache compiled pipelines by plugin registry identity so per-request
// `createApp({ imageProcessor })` on Workers reuses the validated entries.
const pipelinesCache = new WeakMap<
  Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
  DataPlanePipelines
>();

const getOrCreateDataPlanePipelines = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): DataPlanePipelines => {
  const cached = pipelinesCache.get(plugins);
  if (cached !== undefined) return cached;
  const created = createDataPlanePipelines(plugins);
  pipelinesCache.set(plugins, created);
  return created;
};

const mountRoute = (
  app: Hono<{ Variables: AuthVars }>,
  route: PublicDataPlaneRoute,
  handler: ReturnType<typeof createOpenAIResponsesWebSocketHandler>,
): void => {
  for (const path of route.paths) {
    app.on(route.method, path, handler);
  }
};

export const mountDataPlane = (
  app: Hono<{ Variables: AuthVars }>,
  options?: MountDataPlaneOptions,
): void => {
  const plugins = options?.plugins ?? upstreamPluginsByKind;
  const pipelines = getOrCreateDataPlanePipelines(plugins);

  mountDataPlaneHttpRoutes(app, (c, route) => servePipelineHttp(c, {
    entry: pipelines.httpEntry,
    panicResponse: route.panicResponse,
    plugins,
    ...(options?.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
  }));

  mountModelsRoutes(app);

  const openAIResponsesWsHandler = createOpenAIResponsesWebSocketHandler({
    entry: pipelines.openAIResponsesWebSocketEntry,
    plugins,
    createSession: () => createOpenAIResponsesWsSession(getRepo()),
    ...(options?.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
  });
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openAIResponsesWsHandler);
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openAIResponsesWsHandler);
};
