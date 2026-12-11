import type { Hono } from 'hono';

import { servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from './pipelines/common/index.ts';
import { createDataPlanePipelines } from './pipelines/index.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>) => {
  const pipelines = createDataPlanePipelines();

  const mountRoute = (
    route: PublicDataPlaneRoute,
    handler: (c: AuthedContext) => Response | Promise<Response>,
  ) => {
    for (const path of route.paths) app.on(route.method, path, handler);
  };

  const httpRoute = (
    entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
    panicResponse: (error: unknown) => InboundHttpResponse,
  ) => (c: AuthedContext) => servePipelineHttp(c, { entry, panicResponse });

  const alphaSearchHandler = httpRoute(
    pipelines.alphaSearch.entry,
    pipelines.alphaSearch.panicResponse,
  );
  const openaiResponsesHandler = httpRoute(
    pipelines.openaiResponses.generate,
    pipelines.openaiResponses.panicResponse,
  );
  const openaiResponsesCompactHandler = httpRoute(
    pipelines.openaiResponses.compact,
    pipelines.openaiResponses.panicResponse,
  );
  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: pipelines.openaiResponses.webSocket,
  });
  const openaiImagesGenerationsHandler = httpRoute(
    pipelines.openaiImagesGenerations.entry,
    pipelines.openaiImagesGenerations.panicResponse,
  );
  const openaiImagesEditsHandler = httpRoute(
    pipelines.openaiImagesEdits.entry,
    pipelines.openaiImagesEdits.panicResponse,
  );

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, alphaSearchHandler);
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions,
    httpRoute(pipelines.openaiChatCompletions.generate, pipelines.openaiChatCompletions.panicResponse),
  );
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, openaiResponsesHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, openaiResponsesCompactHandler);
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessages,
    httpRoute(pipelines.anthropicMessages.generate, pipelines.anthropicMessages.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens,
    httpRoute(pipelines.anthropicMessages.countTokens, pipelines.anthropicMessages.panicResponse),
  );
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiResponsesWebSocketHandler);
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction,
    httpRoute(pipelines.geminiGenerateContent.action, pipelines.geminiGenerateContent.panicResponse),
  );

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
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings,
    httpRoute(pipelines.openaiEmbeddings.entry, pipelines.openaiEmbeddings.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiCompletions,
    httpRoute(pipelines.openaiCompletions.generate, pipelines.openaiCompletions.panicResponse),
  );
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, openaiImagesGenerationsHandler);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, openaiImagesEditsHandler);
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions,
    httpRoute(pipelines.openaiAudioTranscriptions.entry, pipelines.openaiAudioTranscriptions.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank,
    httpRoute(pipelines.cohereV1Rerank.entry, pipelines.cohereV1Rerank.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank,
    httpRoute(pipelines.cohereV2Rerank.entry, pipelines.cohereV2Rerank.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank,
    httpRoute(pipelines.jinaV1Rerank.entry, pipelines.jinaV1Rerank.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank,
    httpRoute(pipelines.voyageV1Rerank.entry, pipelines.voyageV1Rerank.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne,
    httpRoute(pipelines.typesafeSystemOne.entry, pipelines.typesafeSystemOne.panicResponse),
  );
  mountRoute(
    PUBLIC_DATA_PLANE_ROUTES.openAiDecisions,
    httpRoute(pipelines.openAiDecisions.entry, pipelines.openAiDecisions.panicResponse),
  );
};
