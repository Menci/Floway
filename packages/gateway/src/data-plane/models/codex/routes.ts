// Codex model-provider compatibility namespace. Codex appends `models`,
// `responses`, `responses/compact`, `images/generations`, and `images/edits`
// to this base.
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/models.rs#L31-L43
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/responses.rs#L100-L102
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/compact.rs#L31-L57
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/images.rs#L33-L70
//
// The `azure-api.` marker retains Codex's remote-compaction path. It also makes
// Codex send `store: true`; remote compaction still requires this inseparable
// heuristic, while client-owned search does not consume stored search items.
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/provider.rs#L106-L126
// https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/core/src/client.rs#L890-L906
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

export const mountCodexModelsRoutes = (app: Hono<{ Variables: AuthVars }>): void => {
  for (const path of PUBLIC_DATA_PLANE_ROUTES.codexModels.paths) {
    app.on(PUBLIC_DATA_PLANE_ROUTES.codexModels.method, path, serveModels);
  }
};
