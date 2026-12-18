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
  createUpstreamBranchDispatchStage,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  setDynamicUpstreamBranchResolver,
  type CompiledGatewayHttpRoute,
  type CompiledUpstreamBranch,
  type GatewayHttpRoute,
  type UpstreamBranchRequest,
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
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamRegistry,
  upstreamSpace,
  type OperationResponse,
  type ProtocolOp,
  type UpstreamPipeline,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type { CompiledUpstreamBranch };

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

const STANDARD_UPSTREAM_BRANCH_REQUEST = {
  ...UPSTREAM_REQUEST,
  'inbound.http.headers': required,
} as const;

const OPENAI_RESPONSES_UPSTREAM_BRANCH_REQUEST = {
  ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
  'inbound.http.headers': required,
} as const;

const ANTHROPIC_UPSTREAM_BRANCH_REQUEST = {
  ...UPSTREAM_ANTHROPIC_REQUEST,
  'inbound.http.headers': required,
} as const;

const STANDARD_REQUEST_KEYS = Object.freeze(Object.keys(STANDARD_UPSTREAM_BRANCH_REQUEST));
const OPENAI_RESPONSES_REQUEST_KEYS = Object.freeze(Object.keys(OPENAI_RESPONSES_UPSTREAM_BRANCH_REQUEST));
const ANTHROPIC_REQUEST_KEYS = Object.freeze(Object.keys(ANTHROPIC_UPSTREAM_BRANCH_REQUEST));

type UpstreamBranchSpecMap = {
  readonly [Op in ProtocolOp]: {
    readonly pipeline: Pipeline<UpstreamBranchRequest<Op>, OperationResponse<Op>, UpstreamServices>;
    readonly requestKeys: readonly string[];
  };
};

const UPSTREAM_BRANCH_SPECS_BY_OP: UpstreamBranchSpecMap = {
  openaiChatCompletions: {
    pipeline: compose({
      name: 'gateway:openai-chat-completions:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiChatCompletions')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiResponses: {
    pipeline: compose({
      name: 'gateway:openai-responses:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: OPENAI_RESPONSES_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiResponses')],
    }),
    requestKeys: OPENAI_RESPONSES_REQUEST_KEYS,
  },
  anthropicMessages: {
    pipeline: compose({
      name: 'gateway:anthropic-messages:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: ANTHROPIC_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('anthropicMessages')],
    }),
    requestKeys: ANTHROPIC_REQUEST_KEYS,
  },
  anthropicMessagesCountTokens: {
    pipeline: compose({
      name: 'gateway:anthropic-messages-count-tokens:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: ANTHROPIC_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('anthropicMessagesCountTokens')],
    }),
    requestKeys: ANTHROPIC_REQUEST_KEYS,
  },
  geminiGenerateContent: {
    pipeline: compose({
      name: 'gateway:gemini-generate-content:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('geminiGenerateContent')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  geminiGenerateContentCountTokens: {
    pipeline: compose({
      name: 'gateway:gemini-generate-content-count-tokens:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('geminiGenerateContentCountTokens')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiCompletions: {
    pipeline: compose({
      name: 'gateway:openai-completions:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiCompletions')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiEmbeddings: {
    pipeline: compose({
      name: 'gateway:openai-embeddings:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiEmbeddings')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiImagesGenerations: {
    pipeline: compose({
      name: 'gateway:openai-images-generations:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiImagesGenerations')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiImagesEdits: {
    pipeline: compose({
      name: 'gateway:openai-images-edits:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiImagesEdits')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  openaiAudioTranscriptions: {
    pipeline: compose({
      name: 'gateway:openai-audio-transcriptions:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiAudioTranscriptions')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  rerank: {
    pipeline: compose({
      name: 'gateway:rerank:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.rerank],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('rerank')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  decision: {
    pipeline: compose({
      name: 'gateway:decision:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.decision],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('decision')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
  alphaSearch: {
    pipeline: compose({
      name: 'gateway:alpha-search:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('alphaSearch')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
  },
};

let compiledBranchVersion = -1;
const compiledBranchesByOp = new Map<ProtocolOp, CompiledUpstreamBranch<any>>();

// Lazily compiles and caches a per-op upstream branch snapshot keyed by
// `upstreamRegistry.getVersion()` so lazy-mode `dispatch-upstream` stages can
// dispatch freshly activated plugin kinds after the outer route began running.
export const getCompiledUpstreamBranch = <Op extends ProtocolOp>(
  op: Op,
  kind: string,
): CompiledUpstreamBranch<Op> | undefined => {
  if (upstreamRegistry.find(kind)?.pipelines[op] === undefined) {
    return undefined;
  }
  const version = upstreamRegistry.getVersion();
  if (compiledBranchVersion !== version) {
    compiledBranchesByOp.clear();
    compiledBranchVersion = version;
  }
  let branch = compiledBranchesByOp.get(op) as CompiledUpstreamBranch<Op> | undefined;
  if (branch === undefined) {
    const spec = UPSTREAM_BRANCH_SPECS_BY_OP[op];
    branch = {
      pipeline: compile(spec.pipeline),
      requestKeys: spec.requestKeys,
    };
    compiledBranchesByOp.set(op, branch);
  }
  return branch;
};

setDynamicUpstreamBranchResolver(getCompiledUpstreamBranch);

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

export const resetCompiledDataPlaneForTesting = (): void => {
  cached = null;
  compiledBranchesByOp.clear();
  compiledBranchVersion = -1;
};
