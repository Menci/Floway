// `dispatch-upstream` reads `upstreamRegistry` at `compile()` time so
// `gateway/data-plane` stays statically decoupled from concrete upstream
// packages. All production pipeline compilation lives here
// (`getCompiledDataPlane()` for reads and `rebuildCompiledDataPlane()` when
// plugins update `upstreamRegistry`).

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
import {
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  type CompiledGatewayHttpRoute,
  type GatewayHttpRoute,
  type GatewayServices,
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
  cohereV1RerankRoute,
  cohereV2RerankRoute,
  jinaV1RerankRoute,
  voyageV1RerankRoute,
} from './rerank/index.ts';
import {
  alphaSearchRoute,
  alphaSearchSubRequestPipeline,
} from './search/alpha-search/index.ts';
import { compile, compose, required, type Pipeline, type Space } from '@floway-dev/pipeline';
import {
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  type ProtocolOp,
} from '@floway-dev/upstream';

type PreflightOpSpace = Space<
  { readonly payload: unknown; readonly action: unknown; readonly anthropicBeta: unknown },
  { readonly response: unknown }
>;

type PreflightRequestSpec =
  | typeof GATEWAY_TARGET_REQUEST
  | (typeof GATEWAY_TARGET_REQUEST & { readonly action: typeof required })
  | (typeof GATEWAY_TARGET_REQUEST & { readonly anthropicBeta: typeof required });

const PREFLIGHT_REQUEST_SPECS: Readonly<Record<ProtocolOp, PreflightRequestSpec>> = {
  openaiChatCompletions: GATEWAY_TARGET_REQUEST,
  openaiResponses: { ...GATEWAY_TARGET_REQUEST, action: required },
  anthropicMessages: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
  anthropicMessagesCountTokens: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
  geminiGenerateContent: GATEWAY_TARGET_REQUEST,
  geminiGenerateContentCountTokens: GATEWAY_TARGET_REQUEST,
  openaiCompletions: GATEWAY_TARGET_REQUEST,
  openaiEmbeddings: GATEWAY_TARGET_REQUEST,
  openaiImagesGenerations: GATEWAY_TARGET_REQUEST,
  openaiImagesEdits: GATEWAY_TARGET_REQUEST,
  openaiAudioTranscriptions: GATEWAY_TARGET_REQUEST,
  rerank: GATEWAY_TARGET_REQUEST,
  decision: GATEWAY_TARGET_REQUEST,
  alphaSearch: GATEWAY_TARGET_REQUEST,
};

// Compiles `pipeline` standalone and inside a minimal gateway wrapper matching
// the `dispatch-upstream` request/response boundary for `op`, verifying both
// internal soundness and edge compatibility without mutating `upstreamRegistry`.
export const validateUpstreamPipelineForDataPlane = (
  op: ProtocolOp,
  pipeline: Pipeline<any, any, any>,
): void => {
  compile(pipeline);
  compile(compose({
    name: `gateway:${PROTOCOL_OPS[op].slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces[op] as PreflightOpSpace],
    request: PREFLIGHT_REQUEST_SPECS[op],
    response: OPERATION_RESPONSE,
    stages: [pipeline as Pipeline<Record<never, never>, { readonly response: unknown }, GatewayServices>],
  }));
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
