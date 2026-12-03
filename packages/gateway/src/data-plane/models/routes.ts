import type { Hono } from 'hono';

import { mountCodexModelsRoutes } from './codex/routes.ts';
import { serveGeminiModelInfo } from './gemini.ts';
import { serveModels } from './http.ts';
import type { AuthVars } from '../../middleware/auth.ts';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

const mountRoute = (
  app: Hono<{ Variables: AuthVars }>,
  route: PublicDataPlaneRoute,
  handler: typeof serveModels,
): void => {
  for (const path of route.paths) {
    app.on(route.method, path, handler);
  }
};

export const mountModelsRoutes = (app: Hono<{ Variables: AuthVars }>): void => {
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.models, serveModels);
  mountRoute(app, PUBLIC_DATA_PLANE_ROUTES.geminiModel, serveGeminiModelInfo);
  mountCodexModelsRoutes(app);
};
