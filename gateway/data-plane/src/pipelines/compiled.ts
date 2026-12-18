// Because `gateway/data-plane` stays statically decoupled from concrete
// `@floway-dev/upstream-*` packages, `dispatch-upstream` reads
// `upstreamRegistry` lazily at `compile()` time rather than during module
// evaluation. Keep static compilation centralized in this file
// (`getCompiledDataPlane()` for reads, `rebuildCompiledDataPlane()` when
// plugins update `upstreamRegistry`) instead of adding ad-hoc `compile(...)`
// calls in route modules, stages, or `mountDataPlane()`.

import { openaiAudioTranscriptionsRoute } from './audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensRoute,
  anthropicMessagesRoute,
} from './chat/anthropic-messages/index.ts';
import {
  anthropicMessagesCountTokensTarget,
  anthropicMessagesTarget,
} from './chat/anthropic-messages/target.ts';
import { geminiGenerateContentRoute } from './chat/gemini-generate-content/index.ts';
import {
  geminiGenerateContentCountTokensTarget,
  geminiGenerateContentTarget,
} from './chat/gemini-generate-content/target.ts';
import { openaiChatCompletionsRoute } from './chat/openai-chat-completions/index.ts';
import { openaiChatCompletionsTarget } from './chat/openai-chat-completions/target.ts';
import {
  openaiResponsesCompactRoute,
  openaiResponsesRoute,
} from './chat/openai-responses/index.ts';
import { openaiResponsesTarget } from './chat/openai-responses/target.ts';
import { openaiResponsesWebSocketPipeline } from './chat/openai-responses/websocket/index.ts';
import { openaiResponsesWebSocketTurnPipeline } from './chat/openai-responses/websocket/lib/turn.ts';
import {
  withPreflightUpstreamPipeline,
  type CompiledGatewayHttpRoute,
  type GatewayHttpRoute,
} from './common/index.ts';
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
  openaiImagesEditsTarget,
  openaiImagesGenerationsTarget,
} from './image/openai-images/target.ts';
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
import { compile, type Pipeline } from '@floway-dev/pipeline';
import type { ProtocolOp, UpstreamPipeline, UpstreamServices } from '@floway-dev/upstream';

const PREFLIGHT_PIPELINES_BY_OP: Readonly<Record<ProtocolOp, Pipeline<any, any, any>>> = {
  openaiChatCompletions: openaiChatCompletionsTarget,
  openaiResponses: openaiResponsesTarget,
  anthropicMessages: anthropicMessagesTarget,
  anthropicMessagesCountTokens: anthropicMessagesCountTokensTarget,
  geminiGenerateContent: geminiGenerateContentTarget,
  geminiGenerateContentCountTokens: geminiGenerateContentCountTokensTarget,
  openaiCompletions: openaiCompletionsRoute.pipeline,
  openaiEmbeddings: openaiEmbeddingsRoute.pipeline,
  openaiImagesGenerations: openaiImagesGenerationsTarget,
  openaiImagesEdits: openaiImagesEditsTarget,
  openaiAudioTranscriptions: openaiAudioTranscriptionsRoute.pipeline,
  rerank: cohereV1RerankRoute.pipeline,
  decision: openAiDecisionsRoute.pipeline,
  alphaSearch: alphaSearchSubRequestPipeline,
};

// Compiles the real gateway pipeline for `op` against a single candidate
// upstream pipeline so plugin preflight verifies both internal pipeline
// soundness and `dispatch-upstream` branch edge compatibility without mutating
// `upstreamRegistry`.
export const validateUpstreamPipelineForDataPlane = (
  op: ProtocolOp,
  pipeline: Pipeline<any, any, any>,
): void => {
  const gatewayPipeline = PREFLIGHT_PIPELINES_BY_OP[op];
  withPreflightUpstreamPipeline(
    op,
    pipeline as UpstreamPipeline<ProtocolOp, UpstreamServices>,
    () => {
      compile(gatewayPipeline);
    },
  );
};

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
// the active singleton only if every pipeline compiles cleanly; if compilation
// throws, the previous snapshot stays live.
export const rebuildCompiledDataPlane = (): CompiledDataPlane => {
  const next = compileAllDataPlanePipelines();
  cached = next;
  return next;
};

export const resetCompiledDataPlaneForTesting = (): void => { cached = null; };
