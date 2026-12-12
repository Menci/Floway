import type { Hono } from 'hono';

import { servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import { openaiAudioTranscriptionsRoute } from './pipelines/audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensRoute,
  anthropicMessagesRoute,
} from './pipelines/chat/anthropic-messages/index.ts';
import { geminiGenerateContentRoute } from './pipelines/chat/gemini-generate-content/index.ts';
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
} from './pipelines/common/index.ts';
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
    handler: (c: AuthedContext) => Response | Promise<Response>,
  ) => {
    for (const path of route.paths) app.on(route.method, path, handler);
  };

  const httpRoute = (route: GatewayHttpRoute | CompiledGatewayHttpRoute) => {
    const compiled = 'pipeline' in route ? compileHttpRoute(route) : route;
    return (c: AuthedContext) => servePipelineHttp(c, compiled);
  };

  const alphaSearchHandler = httpRoute(alphaSearchRoute);
  const openaiResponsesHandler = httpRoute(compileOpenAIResponsesRoute(hostedToolSubRequests));
  const openaiResponsesCompactHandler = httpRoute(compileOpenAIResponsesCompactRoute(hostedToolSubRequests));
  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: openaiResponsesWebSocketEntry,
  });
  const openaiImagesGenerationsHandler = httpRoute(openaiImagesGenerationsRoute);
  const openaiImagesEditsHandler = httpRoute(openaiImagesEditsRoute);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, alphaSearchHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, httpRoute(openaiChatCompletionsRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, openaiResponsesHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, openaiResponsesCompactHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, httpRoute(anthropicMessagesRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, httpRoute(anthropicMessagesCountTokensRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiResponsesWebSocketHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, httpRoute(geminiGenerateContentRoute));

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
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, alphaSearchHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, openaiResponsesHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, openaiResponsesCompactHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiResponsesWebSocketHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, openaiImagesGenerationsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, openaiImagesEditsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, serveModels);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.models, serveModels);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, serveGeminiModelInfo);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, httpRoute(openaiEmbeddingsRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, httpRoute(openaiCompletionsRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, openaiImagesGenerationsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, openaiImagesEditsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, httpRoute(openaiAudioTranscriptionsRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, httpRoute(cohereV1RerankRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, httpRoute(cohereV2RerankRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, httpRoute(jinaV1RerankRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, httpRoute(voyageV1RerankRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, httpRoute(typesafeSystemOneRoute));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, httpRoute(openAiDecisionsRoute));
};
