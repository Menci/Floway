import type { Hono } from 'hono';

import { mountDataPlaneHttpRoutes } from './http/routes-table.ts';
import { servePipelineHttp } from './http/serve-pipeline-http.ts';
import { mountModelsRoutes } from './models/routes.ts';
import type { LocalWebSearchService } from './pipelines/common/services.ts';
import { createDataPlanePipelines } from './pipelines/http.ts';
import { createOpenAIResponsesWebSocketHandler } from './websocket/serve-openai-responses-ws.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import type { Repo } from '../repo/types.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface DataPlaneRuntime {
  readonly repo: Repo;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly imageProcessor?: ImageProcessor;
  readonly localWebSearch?: LocalWebSearchService;
}

export type ResolveDataPlaneRuntime = (c: AuthedContext) => DataPlaneRuntime;

export interface MountDataPlaneOptions {
  readonly plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly resolveRuntime: ResolveDataPlaneRuntime;
}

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
  options: MountDataPlaneOptions,
): void => {
  const { plugins, resolveRuntime } = options;
  const pipelines = createDataPlanePipelines(plugins);

  mountDataPlaneHttpRoutes(app, (c, route) => {
    const runtime = resolveRuntime(c);
    return servePipelineHttp(c, {
      entry: pipelines.httpEntry,
      panicResponse: route.panicResponse,
      plugins,
      repo: runtime.repo,
      waitUntil: runtime.waitUntil,
      ...(runtime.imageProcessor !== undefined ? { imageProcessor: runtime.imageProcessor } : {}),
      ...(runtime.localWebSearch !== undefined ? { localWebSearch: runtime.localWebSearch } : {}),
    });
  });

  mountModelsRoutes(app);

  const openAIResponsesWsHandler = createOpenAIResponsesWebSocketHandler({
    entry: pipelines.openaiResponsesWebSocketEntry,
    plugins,
    resolveRuntime,
  });
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openAIResponsesWsHandler);
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openAIResponsesWsHandler);
};
