import type { Hono } from 'hono';

import type { DisabledReasoningReaders } from './codex/models.ts';
import { createDataPlaneAuthMiddleware, servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { isGeminiClient, serveModels } from './models/http.ts';
import { renderGeminiGenerateContentHostError } from './pipelines/chat/gemini-generate-content/lib/errors.ts';
import type { CompiledGatewayHttpRoute, HostErrorRenderer } from './pipelines/common/index.ts';
import { renderOpenAIHostError } from './pipelines/common/lib/openai-errors.ts';
import { getCompiledDataPlane } from './pipelines/compiled.ts';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/gateway-contracts';
import type { AuthedContext, AuthVars } from '@floway-dev/gateway-runtime';

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>, disabledReasoningReaders: DisabledReasoningReaders = {}) => {
  const { httpRoutes, openaiResponsesWebSocket } = getCompiledDataPlane();

  const mountRoute = (
    route: PublicDataPlaneRoute,
    resolveRenderHostError: (c: AuthedContext) => HostErrorRenderer,
    handler: (c: AuthedContext) => Response | Promise<Response>,
  ) => {
    const auth = createDataPlaneAuthMiddleware(resolveRenderHostError);
    for (const path of route.paths) app.on(route.method, path, auth, handler);
  };

  const mountPipelineHttp = (
    route: PublicDataPlaneRoute,
    compiled: CompiledGatewayHttpRoute,
  ) => {
    const resolveRenderHostError = () => compiled.renderHostError;
    mountRoute(route, resolveRenderHostError, c => servePipelineHttp(c, compiled));
  };

  const openaiHostError = () => renderOpenAIHostError;
  const geminiHostError = () => renderGeminiGenerateContentHostError;
  const modelsHostError = (c: AuthedContext): HostErrorRenderer =>
    isGeminiClient(c.req.raw.headers) ? renderGeminiGenerateContentHostError : renderOpenAIHostError;
  const models = (c: AuthedContext) => serveModels(c, disabledReasoningReaders);

  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: openaiResponsesWebSocket,
  });

  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, httpRoutes.alphaSearch);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, httpRoutes.openaiChatCompletions);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, httpRoutes.openaiResponses);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, httpRoutes.openaiResponsesCompact);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, httpRoutes.anthropicMessages);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, httpRoutes.anthropicMessagesCountTokens);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, httpRoutes.geminiGenerateContent);

  // Codex model-provider compatibility namespace. Codex appends `models`,
  // `responses`, `responses/compact`, `images/generations`, `images/edits`,
  // and `search` to this base; the `azure-api.` marker retains remote
  // compaction while provider-scoped command auth reads the Floway token.
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/models.rs#L31-L43
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/responses.rs#L100-L102
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/compact.rs#L31-L57
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/endpoint/images.rs#L33-L70
  // https://github.com/openai/codex/blob/2e1607ee2fa8099a233df7437adee5f16a741905/codex-rs/codex-api/src/endpoint/search.rs#L31-L47
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/codex-api/src/provider.rs#L106-L126
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/core/src/client.rs#L890-L906
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/models-manager/src/manager.rs#L394-L415
  // https://github.com/openai/codex/blob/1bbdb32789e1f79932df44941236ea3658f6e965/codex-rs/model-provider/src/auth.rs#L166-L196
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, httpRoutes.alphaSearch);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, httpRoutes.openaiResponses);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, httpRoutes.openaiResponsesCompact);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, httpRoutes.openaiImagesGenerations);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, httpRoutes.openaiImagesEdits);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, openaiHostError, models);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.models, modelsHostError, models);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, geminiHostError, serveGeminiModelInfo);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, httpRoutes.openaiEmbeddings);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, httpRoutes.openaiCompletions);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, httpRoutes.openaiImagesGenerations);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, httpRoutes.openaiImagesEdits);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, httpRoutes.openaiAudioTranscriptions);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, httpRoutes.cohereV1Rerank);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, httpRoutes.cohereV2Rerank);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, httpRoutes.jinaV1Rerank);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, httpRoutes.voyageV1Rerank);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, httpRoutes.typesafeSystemOne);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, httpRoutes.openAiDecisions);
};
