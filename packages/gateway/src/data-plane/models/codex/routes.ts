// Codex model-provider compatibility listing endpoint.
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/models.rs#L31-L43
//
// Provider-scoped command auth reads the Floway token without replacing the
// account-level Codex login. Command auth is also an explicit remote-model
// refresh gate, so the provider-relative catalog still supplies context-window
// overrides and additional models.
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/models-manager/src/manager.rs#L394-L415
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/model-provider/src/auth.rs#L166-L196

import type { Hono } from 'hono';

import type { AuthVars } from '../../../middleware/auth.ts';
import { serveModels } from '../http.ts';
import { PUBLIC_DATA_PLANE_ROUTES } from '@floway-dev/protocols/common';

export const mountCodexRoutes = (app: Hono<{ Variables: AuthVars }>) => {
  for (const path of PUBLIC_DATA_PLANE_ROUTES.codexModels.paths) {
    app.on(PUBLIC_DATA_PLANE_ROUTES.codexModels.method, path, serveModels);
  }
};
