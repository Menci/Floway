import type { Hono } from 'hono';

import { createDataPlaneAuthMiddleware, servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { isGeminiClient, serveModels } from './models/http.ts';
import { openaiAudioTranscriptionsRoute } from './pipelines/audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensRoute,
  anthropicMessagesRoute,
} from './pipelines/chat/anthropic-messages/index.ts';
import { geminiGenerateContentRoute } from './pipelines/chat/gemini-generate-content/index.ts';
import { renderGeminiGenerateContentHostError } from './pipelines/chat/gemini-generate-content/lib/encode-http.ts';
import { openaiChatCompletionsRoute } from './pipelines/chat/openai-chat-completions/index.ts';
import {
  compileHostedToolSubRequests,
  compileOpenAIResponsesCompactRoute,
  compileOpenAIResponsesRoute,
  compileOpenAIResponsesWebSocketEntry,
} from './pipelines/chat/openai-responses/index.ts';
import {
  compileHttpRoute,
  type CompiledGatewayHttpRoute,
  type GatewayHttpRoute,
  type HostErrorRenderer,
} from './pipelines/common/index.ts';
import { renderOpenAIHostError } from './pipelines/common/lib/openai-errors.ts';
import { openaiCompletionsRoute } from './pipelines/completions/openai-completions/index.ts';
import {
  openAiDecisionsRoute,
  typesafeSystemOneRoute,
} from './pipelines/decision/index.ts';
import { openaiEmbeddingsRoute } from './pipelines/embeddings/openai-embeddings/index.ts';
import {
  openaiImagesEditsRoute,
  openaiImagesGenerationsRoute,
} from './pipelines/image/openai-images/index.ts';
import {
  cohereV1RerankRoute,
  cohereV2RerankRoute,
  jinaV1RerankRoute,
  voyageV1RerankRoute,
} from './pipelines/rerank/index.ts';
import { alphaSearchRoute } from './pipelines/search/alpha-search/index.ts';
import type { AuthedContext, AuthVars } from '@floway-dev/gateway-runtime';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>) => {
  const hostedToolSubRequests = compileHostedToolSubRequests();
  const openaiResponsesWebSocketEntry = compileOpenAIResponsesWebSocketEntry(hostedToolSubRequests);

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
    httpRoute: GatewayHttpRoute | CompiledGatewayHttpRoute,
  ) => {
    const compiled = 'pipeline' in httpRoute ? compileHttpRoute(httpRoute) : httpRoute;
    const resolveRenderHostError = () => compiled.renderHostError;
    mountRoute(route, resolveRenderHostError, c => servePipelineHttp(c, compiled));
  };

  const openaiHostError = () => renderOpenAIHostError;
  const geminiHostError = () => renderGeminiGenerateContentHostError;
  const modelsHostError = (c: AuthedContext): HostErrorRenderer =>
    isGeminiClient(c.req.raw.headers) ? renderGeminiGenerateContentHostError : renderOpenAIHostError;

  const alphaSearchCompiled = compileHttpRoute(alphaSearchRoute);
  const openaiResponsesCompiled = compileOpenAIResponsesRoute(hostedToolSubRequests);
  const openaiResponsesCompactCompiled = compileOpenAIResponsesCompactRoute(hostedToolSubRequests);
  const openaiImagesGenerationsCompiled = compileHttpRoute(openaiImagesGenerationsRoute);
  const openaiImagesEditsCompiled = compileHttpRoute(openaiImagesEditsRoute);

  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: openaiResponsesWebSocketEntry,
  });

  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, alphaSearchCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, openaiChatCompletionsRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, openaiResponsesCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, openaiResponsesCompactCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, anthropicMessagesRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, anthropicMessagesCountTokensRoute);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, geminiGenerateContentRoute);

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
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, alphaSearchCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, openaiResponsesCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, openaiResponsesCompactCompiled);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, openaiImagesGenerationsCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, openaiImagesEditsCompiled);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, openaiHostError, serveModels);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.models, modelsHostError, serveModels);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, geminiHostError, serveGeminiModelInfo);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, openaiEmbeddingsRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, openaiCompletionsRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, openaiImagesGenerationsCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, openaiImagesEditsCompiled);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, openaiAudioTranscriptionsRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, cohereV1RerankRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, cohereV2RerankRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, jinaV1RerankRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, voyageV1RerankRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, typesafeSystemOneRoute);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, openAiDecisionsRoute);
};
