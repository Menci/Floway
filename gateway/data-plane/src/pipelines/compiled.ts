// `dispatch-upstream` reads `upstreamRegistry` at `compile()` time so
// `gateway/data-plane` stays statically decoupled from concrete upstream
// packages. All production pipeline compilation lives here
// (`getCompiledDataPlane()` for reads and `rebuildCompiledDataPlane()` when
// plugins update `upstreamRegistry`).

import { openaiAudioSpeechRoute } from './audio/openai-audio-speech/index.ts';
import { openaiAudioTranscriptionsRoute } from './audio/openai-audio-transcriptions/index.ts';
import {
  anthropicMessagesCountTokensRoute,
  anthropicMessagesRoute,
} from './chat/anthropic-messages/index.ts';
import { geminiGenerateContentRoute } from './chat/gemini-generate-content/index.ts';
import {
  openaiChatCompletionsRoute,
  openaiChatCompletionsSubRequestPipeline,
} from './chat/openai-chat-completions/index.ts';
import {
  openaiResponsesCompactRoute,
  openaiResponsesInputTokensRoute,
  openaiResponsesRoute,
} from './chat/openai-responses/index.ts';
import { openaiResponsesWebSocketPipeline } from './chat/openai-responses/websocket/index.ts';
import { openaiResponsesWebSocketTurnPipeline } from './chat/openai-responses/websocket/lib/turn.ts';
import {
  createUpstreamBranchDispatchStage,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  setDynamicUpstreamBranchResolver,
  type CompiledGatewayHttpRoute,
  type CompiledUpstreamBranch,
  type GatewayHttpRoute,
  type GatewayServices,
  type UpstreamBranchRequest,
} from './common/index.ts';
import { openaiCompletionsRoute } from './completions/openai-completions/index.ts';
import {
  decisionSubRequestPipeline,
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
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamRegistry,
  upstreamSpace,
  type OperationResponse,
  type ProtocolOp,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type { CompiledUpstreamBranch };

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
  openaiResponsesInputTokens: GATEWAY_TARGET_REQUEST,
  anthropicMessages: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
  anthropicMessagesCountTokens: { ...GATEWAY_TARGET_REQUEST, anthropicBeta: required },
  geminiGenerateContent: GATEWAY_TARGET_REQUEST,
  geminiGenerateContentCountTokens: GATEWAY_TARGET_REQUEST,
  openaiCompletions: GATEWAY_TARGET_REQUEST,
  openaiEmbeddings: GATEWAY_TARGET_REQUEST,
  openaiImagesGenerations: GATEWAY_TARGET_REQUEST,
  openaiImagesEdits: GATEWAY_TARGET_REQUEST,
  openaiAudioSpeech: GATEWAY_TARGET_REQUEST,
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
    decision: compile(decisionSubRequestPipeline),
    openaiChatCompletions: compile(openaiChatCompletionsSubRequestPipeline),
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
    openaiResponsesInputTokens: compileHttpRoute(openaiResponsesInputTokensRoute),
    anthropicMessages: compileHttpRoute(anthropicMessagesRoute),
    anthropicMessagesCountTokens: compileHttpRoute(anthropicMessagesCountTokensRoute),
    geminiGenerateContent: compileHttpRoute(geminiGenerateContentRoute),
    openaiEmbeddings: compileHttpRoute(openaiEmbeddingsRoute),
    openaiCompletions: compileHttpRoute(openaiCompletionsRoute),
    openaiImagesGenerations: compileHttpRoute(openaiImagesGenerationsRoute),
    openaiImagesEdits: compileHttpRoute(openaiImagesEditsRoute),
    openaiAudioSpeech: compileHttpRoute(openaiAudioSpeechRoute),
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
  openaiResponsesInputTokens: {
    pipeline: compose({
      name: 'gateway:openai-responses-input-tokens:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesInputTokens],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiResponsesInputTokens')],
    }),
    requestKeys: STANDARD_REQUEST_KEYS,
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
  openaiAudioSpeech: {
    pipeline: compose({
      name: 'gateway:openai-audio-speech:upstream-branch',
      spaces: [upstreamSpace, protocolOpSpaces.openaiAudioSpeech],
      request: STANDARD_UPSTREAM_BRANCH_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [createUpstreamBranchDispatchStage('openaiAudioSpeech')],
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
