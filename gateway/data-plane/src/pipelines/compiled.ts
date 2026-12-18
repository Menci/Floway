// Because `gateway/data-plane` stays statically decoupled from concrete
// `@floway-dev/upstream-*` packages, `dispatch-upstream` reads
// `upstreamRegistry` lazily at `compile()` time rather than during module
// evaluation. To preserve the compile-once invariant without threading
// compiled sub-request or turn handles through stage and route factories,
// every production data-plane pipeline MUST be compiled strictly once in this
// file and read through `getCompiledDataPlane()`. Never add ad-hoc
// `compile(...)` calls in route modules, stages, or `mountDataPlane()`.

import { openaiAudioTranscriptionsRoute } from './audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensRoute,
  anthropicMessagesRoute,
} from './chat/anthropic-messages/index.ts';
import { geminiGenerateContentRoute } from './chat/gemini-generate-content/index.ts';
import { openaiChatCompletionsRoute } from './chat/openai-chat-completions/index.ts';
import {
  openaiResponsesCompactRoute,
  openaiResponsesRoute,
} from './chat/openai-responses/index.ts';
import { openaiResponsesWebSocketPipeline } from './chat/openai-responses/websocket/index.ts';
import { openaiResponsesWebSocketTurnPipeline } from './chat/openai-responses/websocket/lib/turn.ts';
import type { CompiledGatewayHttpRoute, GatewayHttpRoute } from './common/index.ts';
import { openaiCompletionsRoute } from './completions/openai-completions/index.ts';
import {
  geminiDecisionsRoute,
  openAiDecisionsRoute,
  typesafeSystemOneRoute,
} from './decision/index.ts';
import { openaiEmbeddingsRoute } from './embeddings/openai-embeddings/index.ts';
import {
  openaiImagesEditsRoute,
  openaiImagesEditsSubRequestPipeline,
  openaiImagesGenerationsRoute,
  openaiImagesGenerationsSubRequestPipeline,
} from './image/openai-images/index.ts';
import {
  cohereV1RerankRoute,
  cohereV2RerankRoute,
  jinaV1RerankRoute,
  voyageV1RerankRoute,
} from './rerank/index.ts';
import {
  alphaSearchRoute,
  alphaSearchSubRequestPipeline,
} from './search/alpha-search/index.ts';
import { compile } from '@floway-dev/pipeline';

const compileHttpRoute = (route: GatewayHttpRoute): CompiledGatewayHttpRoute => ({
  entry: compile(route.pipeline),
  renderHostError: route.renderHostError,
});

const compileAllDataPlanePipelines = () => ({
  subRequests: {
    alphaSearch: compile(alphaSearchSubRequestPipeline),
    openaiImagesEdits: compile(openaiImagesEditsSubRequestPipeline),
    openaiImagesGenerations: compile(openaiImagesGenerationsSubRequestPipeline),
  },
  openaiResponsesWebSocketTurn: compile(openaiResponsesWebSocketTurnPipeline),
  openaiResponsesWebSocket: compile(openaiResponsesWebSocketPipeline),
  httpRoutes: {
    alphaSearch: compileHttpRoute(alphaSearchRoute),
    openaiChatCompletions: compileHttpRoute(openaiChatCompletionsRoute),
    openaiResponses: compileHttpRoute(openaiResponsesRoute),
    openaiResponsesCompact: compileHttpRoute(openaiResponsesCompactRoute),
    anthropicMessages: compileHttpRoute(anthropicMessagesRoute),
    anthropicMessagesCountTokens: compileHttpRoute(anthropicMessagesCountTokensRoute),
    geminiGenerateContent: compileHttpRoute(geminiGenerateContentRoute),
    openaiEmbeddings: compileHttpRoute(openaiEmbeddingsRoute),
    openaiCompletions: compileHttpRoute(openaiCompletionsRoute),
    openaiImagesGenerations: compileHttpRoute(openaiImagesGenerationsRoute),
    openaiImagesEdits: compileHttpRoute(openaiImagesEditsRoute),
    openaiAudioTranscriptions: compileHttpRoute(openaiAudioTranscriptionsRoute),
    cohereV1Rerank: compileHttpRoute(cohereV1RerankRoute),
    cohereV2Rerank: compileHttpRoute(cohereV2RerankRoute),
    jinaV1Rerank: compileHttpRoute(jinaV1RerankRoute),
    voyageV1Rerank: compileHttpRoute(voyageV1RerankRoute),
    typesafeSystemOne: compileHttpRoute(typesafeSystemOneRoute),
    openAiDecisions: compileHttpRoute(openAiDecisionsRoute),
    geminiDecisions: compileHttpRoute(geminiDecisionsRoute),
  },
});

export type CompiledDataPlane = ReturnType<typeof compileAllDataPlanePipelines>;

let cached: CompiledDataPlane | null = null;

export const getCompiledDataPlane = (): CompiledDataPlane => (cached ??= compileAllDataPlanePipelines());

// Compiles a fresh snapshot against the current `upstreamRegistry` and swaps
// the active singleton only if every pipeline compiles cleanly. If any plugin
// pipeline fails static compilation, the previously active snapshot stays live.
export const rebuildCompiledDataPlane = (): CompiledDataPlane => {
  const next = compileAllDataPlanePipelines();
  cached = next;
  return next;
};

export const resetCompiledDataPlaneForTesting = (): void => { cached = null; };
