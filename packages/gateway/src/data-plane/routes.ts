import type { Context, Hono } from 'hono';

import { mountCodexRoutes } from './codex/routes.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { serveModels } from './models/http.ts';
import type {
  GatewayServices,
  InboundHttpRequest,
  InboundHttpResponse,
} from './pipelines/common/index.ts';
import { servePipelineHttp } from './pipelines/common/index.ts';
import { createDataPlanePipelines } from './pipelines/index.ts';
import { mountPublicRoute } from './public-route.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import type { GatewayRuntimeBindings } from '../runtime/bindings.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';
import { PUBLIC_DATA_PLANE_ROUTES } from '@floway-dev/protocols/common';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { initOpenAIResponsesWebSocketUpgradeResolver } from './pipelines/chat/openai-responses/websocket/index.ts';

export interface MountDataPlaneOptions {
  readonly plugins: readonly UpstreamPlugin[];
  readonly resolveRuntimeBindings?: (c: Context) => GatewayRuntimeBindings;
}

export const mountDataPlane = (
  app: Hono<{ Variables: AuthVars }>,
  options: MountDataPlaneOptions,
) => {
  const pipelines = createDataPlanePipelines(options.plugins);
  const resolveBindings = options.resolveRuntimeBindings;

  const httpRoute = (
    entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>,
    panicResponse?: (error: unknown) => Response,
  ) => (c: AuthedContext) => servePipelineHttp(c, {
    entry,
    ...(resolveBindings !== undefined ? { resolveBindings } : {}),
    ...(panicResponse !== undefined ? { panicResponse } : {}),
  });

  const alphaSearchHandler = httpRoute(pipelines.alphaSearch);
  const openaiResponsesHandler = httpRoute(
    pipelines.openaiResponses.httpEntry,
    pipelines.openaiResponses.panicResponse,
  );
  const openaiResponsesCompactHandler = httpRoute(
    pipelines.openaiResponses.compactEntry,
    pipelines.openaiResponses.panicResponse,
  );
  const openaiResponsesWebSocketHandler = pipelines.openaiResponses.createWebSocketHandler({
    ...(resolveBindings !== undefined ? { resolveBindings } : {}),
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
