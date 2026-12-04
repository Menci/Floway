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

import type { AuthedContext, AuthVars } from '../../middleware/auth.ts';
import { serveModels } from '../models/http.ts';
import { mountPublicRoute } from '../public-route.ts';
import { PUBLIC_DATA_PLANE_ROUTES } from '@floway-dev/protocols/common';

export type CodexDataPlaneHandler = (c: AuthedContext) => Response | Promise<Response>;

export interface CodexRouteHandlers {
  readonly alphaSearch: CodexDataPlaneHandler;
  readonly openaiResponses: CodexDataPlaneHandler;
  readonly openaiResponsesCompact: CodexDataPlaneHandler;
  readonly openaiResponsesWebSocket: CodexDataPlaneHandler;
  readonly openaiImagesGenerations: CodexDataPlaneHandler;
  readonly openaiImagesEdits: CodexDataPlaneHandler;
}

export const mountCodexRoutes = (
  app: Hono<{ Variables: AuthVars }>,
  handlers: CodexRouteHandlers,
) => {
  // Register the manifest's Codex-specific search path with the general
  // alpha-search handler.
  // https://github.com/openai/codex/blob/2e1607ee2fa8099a233df7437adee5f16a741905/codex-rs/codex-api/src/endpoint/search.rs#L31-L47
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, (method, path) => app.on(method, path, handlers.alphaSearch));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, (method, path) => app.on(method, path, handlers.openaiResponses));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, (method, path) => app.on(method, path, handlers.openaiResponsesCompact));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, (method, path) => app.on(method, path, handlers.openaiResponsesWebSocket));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, (method, path) => app.on(method, path, handlers.openaiImagesGenerations));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, (method, path) => app.on(method, path, handlers.openaiImagesEdits));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, (method, path) => app.on(method, path, serveModels));
};
