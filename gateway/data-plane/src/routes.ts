import type { Hono } from 'hono';

import { servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import { openaiAudioTranscriptionsEntry } from './pipelines/audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensEntry,
  anthropicMessagesEntry,
} from './pipelines/chat/anthropic-messages/index.ts';
import { geminiGenerateContentEntry } from './pipelines/chat/gemini-generate-content/index.ts';
import { openaiChatCompletionsEntry } from './pipelines/chat/openai-chat-completions/index.ts';
import {
  getOpenAIResponsesWebSocketEntry,
  getWebSocketTurnEntry,
  openaiResponsesCompactEntry,
  openaiResponsesEntry,
} from './pipelines/chat/openai-responses/index.ts';
import type { GatewayHttpRouteEntry } from './pipelines/common/index.ts';
import { openaiCompletionsEntry } from './pipelines/completions/openai-completions/index.ts';
import {
  openAiDecisionsEntry,
  typesafeSystemOneEntry,
} from './pipelines/decision/index.ts';
import { openaiEmbeddingsEntry } from './pipelines/embeddings/openai-embeddings/index.ts';
import {
  getOpenAIImagesEditsSubRequestEntry,
  getOpenAIImagesGenerationsSubRequestEntry,
  openaiImagesEditsEntry,
  openaiImagesGenerationsEntry,
} from './pipelines/image/openai-images/index.ts';
import {
  cohereV1RerankEntry,
  cohereV2RerankEntry,
  jinaV1RerankEntry,
  voyageV1RerankEntry,
} from './pipelines/rerank/index.ts';
import { alphaSearchEntry, getAlphaSearchSubRequestEntry } from './pipelines/search/alpha-search/index.ts';
import type { AuthedContext, AuthVars } from '@floway-dev/gateway-runtime';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>) => {
  // Validate and cache every sub-request and turn pipeline eagerly at startup
  // alongside the HTTP and WebSocket routes so miswired upstream registrations
  // fail fast at boot rather than on the first request.
  getOpenAIImagesEditsSubRequestEntry();
  getOpenAIImagesGenerationsSubRequestEntry();
  getAlphaSearchSubRequestEntry();
  getWebSocketTurnEntry();
  const openaiResponsesWebSocketEntry = getOpenAIResponsesWebSocketEntry();

  const mountRoute = (
    route: PublicDataPlaneRoute,
    handler: (c: AuthedContext) => Response | Promise<Response>,
  ) => {
    for (const path of route.paths) app.on(route.method, path, handler);
  };

  const httpRoute = (route: GatewayHttpRouteEntry) => {
    const { entry, panicResponse } = route;
    return (c: AuthedContext) => servePipelineHttp(c, { entry, panicResponse });
  };

  const alphaSearchHandler = httpRoute(alphaSearchEntry);
  const openaiResponsesHandler = httpRoute(openaiResponsesEntry);
  const openaiResponsesCompactHandler = httpRoute(openaiResponsesCompactEntry);
  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: openaiResponsesWebSocketEntry,
  });
  const openaiImagesGenerationsHandler = httpRoute(openaiImagesGenerationsEntry);
  const openaiImagesEditsHandler = httpRoute(openaiImagesEditsEntry);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, alphaSearchHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, httpRoute(openaiChatCompletionsEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, openaiResponsesHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, openaiResponsesCompactHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, httpRoute(anthropicMessagesEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, httpRoute(anthropicMessagesCountTokensEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiResponsesWebSocketHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, httpRoute(geminiGenerateContentEntry));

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
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, httpRoute(openaiEmbeddingsEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, httpRoute(openaiCompletionsEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, openaiImagesGenerationsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, openaiImagesEditsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, httpRoute(openaiAudioTranscriptionsEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, httpRoute(cohereV1RerankEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, httpRoute(cohereV2RerankEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, httpRoute(jinaV1RerankEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, httpRoute(voyageV1RerankEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, httpRoute(typesafeSystemOneEntry));
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, httpRoute(openAiDecisionsEntry));
};
