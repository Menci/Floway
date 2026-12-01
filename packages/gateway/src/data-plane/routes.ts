import type { Hono } from 'hono';

import { mountDataPlaneHttpRoutes } from './http/routes.ts';
import { mountCodexRoutes } from './models/codex/routes.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import { openaiResponsesWebSocket } from './websocket/openai-responses.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

const mountRoute = (
  app: Hono<{ Variables: AuthVars }>,
  route: PublicDataPlaneRoute,
  handler: (c: AuthedContext) => Response | Promise<Response>,
): void => {
  for (const path of route.paths) {
    app.on(route.method, path, handler);
  }
};

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>): void => {
  mountDataPlaneHttpRoutes(app);

  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiResponsesWebSocket);
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiResponsesWebSocket);

  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.models, serveModels);
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.geminiModel, serveGeminiModelInfo);
  mountCodexRoutes(app);
};
