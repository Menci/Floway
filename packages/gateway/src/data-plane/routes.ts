import type { Hono } from 'hono';

import { mountCodexRoutes } from './codex/routes.ts';
import { servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './pipelines/chat/openai-responses/lib/items.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from './pipelines/common/index.ts';
import { createDataPlanePipelines } from './pipelines/index.ts';
import { mountPublicRoute } from './public-route.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';
import { PUBLIC_DATA_PLANE_ROUTES } from '@floway-dev/protocols/common';

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>) => {
  const pipelines = createDataPlanePipelines();

  const httpRoute = (
    entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
    panicResponse?: (error: unknown) => InboundHttpResponse,
  ) => (c: AuthedContext) => servePipelineHttp(c, {
    entry,
    ...(panicResponse !== undefined ? { panicResponse } : {}),
  });

  const alphaSearchHandler = httpRoute(pipelines.alphaSearch);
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
    upgradeHeaders: [[OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]],
  });
  const openaiImagesGenerationsHandler = httpRoute(pipelines.openaiImagesGenerations);
  const openaiImagesEditsHandler = httpRoute(pipelines.openaiImagesEdits);

  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, (method, path) => app.on(method, path, alphaSearchHandler));

  mountPublicRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions,
    (method, path) => app.on(
      method,
      path,
      httpRoute(pipelines.openaiChatCompletions.generate, pipelines.openaiChatCompletions.panicResponse),
    ),
  );
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, (method, path) => app.on(method, path, openaiResponsesHandler));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, (method, path) => app.on(method, path, openaiResponsesCompactHandler));
  mountPublicRoute(
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessages,
    (method, path) => app.on(
      method,
      path,
      httpRoute(pipelines.anthropicMessages.generate, pipelines.anthropicMessages.panicResponse),
    ),
  );
  mountPublicRoute(
    PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens,
    (method, path) => app.on(
      method,
      path,
      httpRoute(pipelines.anthropicMessages.countTokens, pipelines.anthropicMessages.panicResponse),
    ),
  );
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, (method, path) => app.on(method, path, openaiResponsesWebSocketHandler));
  mountPublicRoute(
    PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction,
    (method, path) => app.on(
      method,
      path,
      httpRoute(pipelines.geminiGenerateContent.action, pipelines.geminiGenerateContent.panicResponse),
    ),
  );

  mountCodexRoutes(app, {
    alphaSearch: alphaSearchHandler,
    openaiResponses: openaiResponsesHandler,
    openaiResponsesCompact: openaiResponsesCompactHandler,
    openaiResponsesWebSocket: openaiResponsesWebSocketHandler,
    openaiImagesGenerations: openaiImagesGenerationsHandler,
    openaiImagesEdits: openaiImagesEditsHandler,
  });

  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.models, (method, path) => app.on(method, path, serveModels));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, (method, path) => app.on(method, path, serveGeminiModelInfo));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, (method, path) => app.on(method, path, httpRoute(pipelines.openaiEmbeddings)));
  mountPublicRoute(
    PUBLIC_DATA_PLANE_ROUTES.openaiCompletions,
    (method, path) => app.on(
      method,
      path,
      httpRoute(pipelines.openaiCompletions.generate, pipelines.openaiCompletions.panicResponse),
    ),
  );
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, (method, path) => app.on(method, path, openaiImagesGenerationsHandler));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, (method, path) => app.on(method, path, openaiImagesEditsHandler));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, (method, path) => app.on(method, path, httpRoute(pipelines.openaiAudioTranscriptions)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, (method, path) => app.on(method, path, httpRoute(pipelines.cohereV1Rerank)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, (method, path) => app.on(method, path, httpRoute(pipelines.cohereV2Rerank)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, (method, path) => app.on(method, path, httpRoute(pipelines.jinaV1Rerank)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, (method, path) => app.on(method, path, httpRoute(pipelines.voyageV1Rerank)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, (method, path) => app.on(method, path, httpRoute(pipelines.typesafeSystemOne)));
  mountPublicRoute(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, (method, path) => app.on(method, path, httpRoute(pipelines.openAiDecisions)));
};
