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
import { geminiGenerateContentRoute } from './chat/gemini-generate-content/index.ts';
import { openaiChatCompletionsRoute } from './chat/openai-chat-completions/index.ts';
import {
  openaiResponsesCompactRoute,
  openaiResponsesRoute,
} from './chat/openai-responses/index.ts';
import { openaiResponsesWebSocketPipeline } from './chat/openai-responses/websocket/index.ts';
import { openaiResponsesWebSocketTurnPipeline } from './chat/openai-responses/websocket/lib/turn.ts';
import {
  createDispatchUpstreamStage,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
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
  cohereV1RerankRoute,
  cohereV2RerankRoute,
  jinaV1RerankRoute,
  voyageV1RerankRoute,
} from './rerank/index.ts';
import {
  alphaSearchRoute,
  alphaSearchSubRequestPipeline,
} from './search/alpha-search/index.ts';
import { compile, compose, required, type Pipeline } from '@floway-dev/pipeline';
import {
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  type ProtocolOp,
  type UpstreamPipeline,
  type UpstreamServices,
} from '@floway-dev/upstream';

const UNREACHABLE_PREFLIGHT_ERROR = (): never => {
  throw new Error('Preflight validation pipeline must not be executed');
};

type PreflightPipelineFactory<Op extends ProtocolOp> = (
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
) => Pipeline<any, any, any>;

const PREFLIGHT_PIPELINES_BY_OP: {
  readonly [Op in ProtocolOp]: PreflightPipelineFactory<Op>;
} = {
  openaiChatCompletions: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiChatCompletions.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiChatCompletions', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiResponses: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiResponses.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: { ...GATEWAY_TARGET_REQUEST, action: required },
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiResponses', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  anthropicMessages: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.anthropicMessages.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('anthropicMessages', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  anthropicMessagesCountTokens: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('anthropicMessagesCountTokens', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  geminiGenerateContent: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.geminiGenerateContent.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('geminiGenerateContent', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  geminiGenerateContentCountTokens: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.geminiGenerateContentCountTokens.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiCompletions: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiCompletions.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiCompletions],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiCompletions', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiEmbeddings: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiEmbeddings.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiEmbeddings', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiImagesGenerations: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiImagesGenerations.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesGenerations],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiImagesGenerations', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiImagesEdits: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiImagesEdits.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiImagesEdits],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiImagesEdits', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  openaiAudioTranscriptions: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('openaiAudioTranscriptions', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  rerank: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.rerank.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.rerank],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('rerank', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  decision: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.decision.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.decision],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('decision', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
  alphaSearch: pipeline => compose({
    name: `gateway:${PROTOCOL_OPS.alphaSearch.slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces.alphaSearch],
    request: GATEWAY_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [createDispatchUpstreamStage('alphaSearch', {
      unsupportedUpstreamError: UNREACHABLE_PREFLIGHT_ERROR,
      targets: { __preflight__: pipeline },
    })],
  }),
};

// Compiles a minimal gateway `dispatch-upstream` pipeline for `op` against a
// single candidate upstream pipeline so plugin preflight verifies both internal
// pipeline soundness and branch edge compatibility without mutating
// `upstreamRegistry` or global state.
export const validateUpstreamPipelineForDataPlane = <Op extends ProtocolOp>(
  op: Op,
  pipeline: Pipeline<any, any, any>,
): void => {
  compile(PREFLIGHT_PIPELINES_BY_OP[op](pipeline as UpstreamPipeline<Op, UpstreamServices>));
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
