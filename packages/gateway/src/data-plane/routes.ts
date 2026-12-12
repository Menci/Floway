import type { Hono } from 'hono';

import { createDataPlaneAuthMiddleware, servePipelineHttp } from './hosts/http.ts';
import { servePipelineWebSocket } from './hosts/websocket.ts';
import { serveGeminiModelInfo } from './models/gemini.ts';
import { isGeminiClient, serveModels } from './models/http.ts';
import type { AuthedContext, AuthVars } from '../middleware/auth.ts';
import { openaiAudioTranscriptionsEntry } from './pipelines/audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensEntry,
  anthropicMessagesEntry,
} from './pipelines/chat/anthropic-messages/index.ts';
import { geminiGenerateContentEntry } from './pipelines/chat/gemini-generate-content/index.ts';
import { renderGeminiGenerateContentHostError } from './pipelines/chat/gemini-generate-content/lib/encode-http.ts';
import { openaiChatCompletionsEntry } from './pipelines/chat/openai-chat-completions/index.ts';
import {
  openaiResponsesCompactEntry,
  openaiResponsesEntry,
  openaiResponsesWebSocketEntry,
} from './pipelines/chat/openai-responses/index.ts';
import type {
  GatewayServices,
  HostErrorRenderer,
  InboundHttpRequest,
  InboundHttpResponse,
} from './pipelines/common/index.ts';
import { renderOpenAIHostError } from './pipelines/common/lib/openai-errors.ts';
import { openaiCompletionsEntry } from './pipelines/completions/openai-completions/index.ts';
import {
  openAiDecisionsEntry,
  typesafeSystemOneEntry,
} from './pipelines/decision/index.ts';
import { openaiEmbeddingsEntry } from './pipelines/embeddings/openai-embeddings/index.ts';
import {
  openaiImagesEditsEntry,
  openaiImagesGenerationsEntry,
} from './pipelines/image/openai-images/index.ts';
import {
  cohereV1RerankEntry,
  cohereV2RerankEntry,
  jinaV1RerankEntry,
  voyageV1RerankEntry,
} from './pipelines/rerank/index.ts';
import { alphaSearchEntry } from './pipelines/search/alpha-search/index.ts';
import type { CompiledPipeline } from '@floway-dev/pipeline';
import { PUBLIC_DATA_PLANE_ROUTES, type PublicDataPlaneRoute } from '@floway-dev/protocols/common';

interface HttpPipelineRoute {
  readonly entry: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly renderHostError: HostErrorRenderer;
}

export const mountDataPlane = (app: Hono<{ Variables: AuthVars }>) => {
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
    pipeline: HttpPipelineRoute,
  ) => {
    const resolveRenderHostError = () => pipeline.renderHostError;
    mountRoute(route, resolveRenderHostError, c => servePipelineHttp(c, pipeline));
  };

  const openaiHostError = () => renderOpenAIHostError;
  const geminiHostError = () => renderGeminiGenerateContentHostError;
  const modelsHostError = (c: AuthedContext): HostErrorRenderer =>
    isGeminiClient(c.req.raw.headers) ? renderGeminiGenerateContentHostError : renderOpenAIHostError;

  const openaiResponsesWebSocketHandler = (c: AuthedContext) => servePipelineWebSocket(c, {
    entry: openaiResponsesWebSocketEntry,
  });

  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.alphaSearch, alphaSearchEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiChatCompletions, openaiChatCompletionsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponses, openaiResponsesEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesCompact, openaiResponsesCompactEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessages, anthropicMessagesEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.anthropicMessagesCountTokens, anthropicMessagesCountTokensEntry);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.openaiResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.geminiGenerateContentAction, geminiGenerateContentEntry);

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
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexAlphaSearch, alphaSearchEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponses, openaiResponsesEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesCompact, openaiResponsesCompactEntry);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIResponsesWebSocket, openaiHostError, openaiResponsesWebSocketHandler);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesGenerations, openaiImagesGenerationsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.codexOpenAIImagesEdits, openaiImagesEditsEntry);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.codexModels, openaiHostError, serveModels);

  mountRoute(PUBLIC_DATA_PLANE_ROUTES.models, modelsHostError, serveModels);
  mountRoute(PUBLIC_DATA_PLANE_ROUTES.geminiModel, geminiHostError, serveGeminiModelInfo);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiEmbeddings, openaiEmbeddingsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiCompletions, openaiCompletionsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesGenerations, openaiImagesGenerationsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiImagesEdits, openaiImagesEditsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openaiAudioTranscriptions, openaiAudioTranscriptionsEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV1Rerank, cohereV1RerankEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.cohereV2Rerank, cohereV2RerankEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.jinaV1Rerank, jinaV1RerankEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.voyageV1Rerank, voyageV1RerankEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.typesafeSystemOne, typesafeSystemOneEntry);
  mountPipelineHttp(PUBLIC_DATA_PLANE_ROUTES.openAiDecisions, openAiDecisionsEntry);
};
