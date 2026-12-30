// `dispatch-upstream` reads `upstreamRegistry` at `compile()` time so
// `gateway/data-plane` stays statically decoupled from concrete upstream
// packages. All production pipeline compilation funnels through `compileGraph`
// here, cached by exact dependency on the specific `(op -> targets)` maps
// baked into `scope.to` during compilation.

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
  captureBakedUpstreamOps,
  createUpstreamBranchDispatchStage,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  setDynamicUpstreamBranchResolver,
  type BakedUpstreamOpTargets,
  type CompiledGatewayHttpRoute,
  type CompiledUpstreamBranch,
  type GatewayHttpRoute,
  type GatewayServices,
  type HostErrorRenderer,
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
import {
  compile,
  compose,
  required,
  type CompiledPipeline,
  type Pipeline,
  type Space,
} from '@floway-dev/pipeline';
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

export type DataPlaneCompileKind =
  | 'http-route'
  | 'sub-request'
  | 'websocket'
  | 'websocket-turn'
  | 'upstream-branch'
  | 'preflight-upstream';

export interface DataPlaneCompileStats {
  readonly total: number;
  readonly byKind: Readonly<Record<DataPlaneCompileKind, number>>;
  readonly byTarget: ReadonlyMap<string, number>;
}

export interface CompiledPipelineOptions {
  readonly dynamicUpstreamDispatch?: boolean;
}

const createEmptyCompileCountsByKind = (): Record<DataPlaneCompileKind, number> => ({
  'http-route': 0,
  'sub-request': 0,
  websocket: 0,
  'websocket-turn': 0,
  'upstream-branch': 0,
  'preflight-upstream': 0,
});

let compileTotal = 0;
let compileByKind = createEmptyCompileCountsByKind();
let compileByTarget = new Map<string, number>();

const recordCompile = (kind: DataPlaneCompileKind, target: string): void => {
  compileTotal += 1;
  compileByKind[kind] += 1;
  const key = `${kind}:${target}`;
  compileByTarget.set(key, (compileByTarget.get(key) ?? 0) + 1);
};

export const getDataPlaneCompileStatsForTesting = (): DataPlaneCompileStats => ({
  total: compileTotal,
  byKind: { ...compileByKind },
  byTarget: new Map(compileByTarget),
});

export const resetDataPlaneCompileStatsForTesting = (): void => {
  compileTotal = 0;
  compileByKind = createEmptyCompileCountsByKind();
  compileByTarget = new Map();
};

const compileGraph = <Req, Res, S>(
  kind: DataPlaneCompileKind,
  target: string,
  pipeline: Pipeline<Req, Res, S>,
): {
  readonly compiled: CompiledPipeline<Req, Res, S>;
  readonly bakedOps: BakedUpstreamOpTargets;
} => {
  recordCompile(kind, target);
  const { result, bakedOps } = captureBakedUpstreamOps(() => compile(pipeline));
  return { compiled: result, bakedOps };
};

const EMPTY_TARGET_MAP: ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>> = new Map();

let cachedTargetsVersion = -1;
let cachedTargetsByOp = new Map<ProtocolOp, ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>>>();

const currentUpstreamTargetsForOp = (
  op: ProtocolOp,
): ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>> => {
  const version = upstreamRegistry.getVersion();
  if (cachedTargetsVersion !== version) {
    const byOp = new Map<ProtocolOp, Map<string, UpstreamPipeline<any, UpstreamServices>>>();
    for (const registration of upstreamRegistry.list()) {
      for (const [opKey, pipeline] of Object.entries(registration.pipelines)) {
        if (pipeline === undefined) continue;
        let map = byOp.get(opKey as ProtocolOp);
        if (map === undefined) {
          map = new Map();
          byOp.set(opKey as ProtocolOp, map);
        }
        map.set(registration.kind, pipeline);
      }
    }
    cachedTargetsByOp = byOp;
    cachedTargetsVersion = version;
  }
  return cachedTargetsByOp.get(op) ?? EMPTY_TARGET_MAP;
};

const sameTargetMap = (
  left: ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>>,
  right: ReadonlyMap<string, UpstreamPipeline<any, UpstreamServices>>,
): boolean => {
  if (left.size !== right.size) return false;
  for (const [kind, pipeline] of left) {
    if (right.get(kind) !== pipeline) return false;
  }
  return true;
};

const sameBakedUpstreamOps = (bakedOps: BakedUpstreamOpTargets): boolean => {
  for (const [op, bakedTargets] of bakedOps) {
    if (!sameTargetMap(bakedTargets, currentUpstreamTargetsForOp(op))) return false;
  }
  return true;
};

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
  compileGraph('preflight-upstream', op, pipeline);
  compileGraph('preflight-upstream', `${op}:wrapper`, compose({
    name: `gateway:${PROTOCOL_OPS[op].slug}:preflight`,
    spaces: [gatewaySpace, protocolOpSpaces[op] as PreflightOpSpace],
    request: PREFLIGHT_REQUEST_SPECS[op],
    response: OPERATION_RESPONSE,
    stages: [pipeline as Pipeline<Record<never, never>, { readonly response: unknown }, GatewayServices>],
  }));
};

const HTTP_ROUTES = {
  alphaSearch: alphaSearchRoute,
  openaiChatCompletions: openaiChatCompletionsRoute,
  openaiResponses: openaiResponsesRoute,
  openaiResponsesCompact: openaiResponsesCompactRoute,
  openaiResponsesInputTokens: openaiResponsesInputTokensRoute,
  anthropicMessages: anthropicMessagesRoute,
  anthropicMessagesCountTokens: anthropicMessagesCountTokensRoute,
  geminiGenerateContent: geminiGenerateContentRoute,
  openaiEmbeddings: openaiEmbeddingsRoute,
  openaiCompletions: openaiCompletionsRoute,
  openaiImagesGenerations: openaiImagesGenerationsRoute,
  openaiImagesEdits: openaiImagesEditsRoute,
  openaiAudioSpeech: openaiAudioSpeechRoute,
  openaiAudioTranscriptions: openaiAudioTranscriptionsRoute,
  cohereV1Rerank: cohereV1RerankRoute,
  cohereV2Rerank: cohereV2RerankRoute,
  jinaV1Rerank: jinaV1RerankRoute,
  voyageV1Rerank: voyageV1RerankRoute,
  typesafeSystemOne: typesafeSystemOneRoute,
  openAiDecisions: openAiDecisionsRoute,
  geminiDecisions: geminiDecisionsRoute,
} as const satisfies Readonly<Record<string, GatewayHttpRoute>>;

export type HttpRouteKey = keyof typeof HTTP_ROUTES;

export const HTTP_ROUTE_KEYS = Object.keys(HTTP_ROUTES) as readonly HttpRouteKey[];

export const getHttpRouteHostErrorRenderer = (
  routeKey: HttpRouteKey,
): HostErrorRenderer => HTTP_ROUTES[routeKey].renderHostError;

interface CachedHttpRoute {
  readonly compiled: CompiledGatewayHttpRoute;
  readonly bakedOps: BakedUpstreamOpTargets;
  upstreamVersion: number;
}

const cachedHttpRoutes = new Map<HttpRouteKey, CachedHttpRoute>();

export const getCompiledHttpRoute = (
  routeKey: HttpRouteKey,
  options?: CompiledPipelineOptions,
): CompiledGatewayHttpRoute => {
  const dynamicUpstreamDispatch = options?.dynamicUpstreamDispatch === true;
  const upstreamVersion = upstreamRegistry.getVersion();
  const cached = cachedHttpRoutes.get(routeKey);
  if (
    cached !== undefined
    && (dynamicUpstreamDispatch || cached.upstreamVersion === upstreamVersion)
  ) {
    return cached.compiled;
  }
  if (cached !== undefined && sameBakedUpstreamOps(cached.bakedOps)) {
    cached.upstreamVersion = upstreamVersion;
    return cached.compiled;
  }

  const route = HTTP_ROUTES[routeKey];
  const { compiled: entry, bakedOps } = compileGraph('http-route', routeKey, route.pipeline);
  const compiled: CompiledGatewayHttpRoute = {
    entry,
    renderHostError: route.renderHostError,
  };
  cachedHttpRoutes.set(routeKey, { compiled, bakedOps, upstreamVersion });
  return compiled;
};

interface CachedSlotEntry<Req, Res, S> {
  readonly compiled: CompiledPipeline<Req, Res, S>;
  readonly bakedOps: BakedUpstreamOpTargets;
  upstreamVersion: number;
}

const createCompiledSlot = <Req, Res, S>(
  kind: DataPlaneCompileKind,
  target: string,
  pipeline: Pipeline<Req, Res, S>,
) => {
  let entry: CachedSlotEntry<Req, Res, S> | null = null;
  return {
    get: (options?: CompiledPipelineOptions): CompiledPipeline<Req, Res, S> => {
      const dynamicUpstreamDispatch = options?.dynamicUpstreamDispatch === true;
      const upstreamVersion = upstreamRegistry.getVersion();
      if (entry !== null && (dynamicUpstreamDispatch || entry.upstreamVersion === upstreamVersion)) {
        return entry.compiled;
      }
      if (entry !== null && sameBakedUpstreamOps(entry.bakedOps)) {
        entry.upstreamVersion = upstreamVersion;
        return entry.compiled;
      }
      const { compiled, bakedOps } = compileGraph(kind, target, pipeline);
      entry = { compiled, bakedOps, upstreamVersion };
      return compiled;
    },
    reset: (): void => {
      entry = null;
    },
  };
};

const SUB_REQUEST_PIPELINES = {
  alphaSearch: alphaSearchSubRequestPipeline,
  decision: decisionSubRequestPipeline,
  openaiChatCompletions: openaiChatCompletionsSubRequestPipeline,
  openaiImagesEdits: openaiImagesEditsSubRequestPipeline,
  openaiImagesGenerations: openaiImagesGenerationsSubRequestPipeline,
} as const;

export type SubRequestPipelineKey = keyof typeof SUB_REQUEST_PIPELINES;

const subRequestSlots = {
  alphaSearch: createCompiledSlot('sub-request', 'alphaSearch', SUB_REQUEST_PIPELINES.alphaSearch),
  decision: createCompiledSlot('sub-request', 'decision', SUB_REQUEST_PIPELINES.decision),
  openaiChatCompletions: createCompiledSlot('sub-request', 'openaiChatCompletions', SUB_REQUEST_PIPELINES.openaiChatCompletions),
  openaiImagesEdits: createCompiledSlot('sub-request', 'openaiImagesEdits', SUB_REQUEST_PIPELINES.openaiImagesEdits),
  openaiImagesGenerations: createCompiledSlot('sub-request', 'openaiImagesGenerations', SUB_REQUEST_PIPELINES.openaiImagesGenerations),
} as const;

type SubRequestCompiledPipelineMap = {
  readonly [K in SubRequestPipelineKey]: ReturnType<(typeof subRequestSlots)[K]['get']>;
};

export const getCompiledSubRequest = <K extends SubRequestPipelineKey>(
  key: K,
  options?: CompiledPipelineOptions,
): SubRequestCompiledPipelineMap[K] =>
  subRequestSlots[key].get(options) as SubRequestCompiledPipelineMap[K];

const webSocketPipelineSlot = createCompiledSlot(
  'websocket',
  'openaiResponsesWebSocket',
  openaiResponsesWebSocketPipeline,
);

const webSocketTurnSlot = createCompiledSlot(
  'websocket-turn',
  'openaiResponsesWebSocketTurn',
  openaiResponsesWebSocketTurnPipeline,
);

// `openaiResponsesWebSocket` has no `dispatch-upstream` stages, so it never
// depends on `upstreamRegistry` and compiles once until reset.
export const getCompiledWebSocketPipeline = () =>
  webSocketPipelineSlot.get({ dynamicUpstreamDispatch: true });

export const getCompiledWebSocketTurn = (options?: CompiledPipelineOptions) =>
  webSocketTurnSlot.get(options);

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

const upstreamBranchSlots = new Map<
  ProtocolOp,
  ReturnType<typeof createCompiledSlot<any, any, UpstreamServices>>
>();
for (const [op, spec] of Object.entries(UPSTREAM_BRANCH_SPECS_BY_OP) as Array<
  [ProtocolOp, UpstreamBranchSpecMap[ProtocolOp]]
>) {
  upstreamBranchSlots.set(
    op,
    createCompiledSlot('upstream-branch', op, spec.pipeline as Pipeline<any, any, UpstreamServices>),
  );
}

const getCompiledUpstreamBranch = <Op extends ProtocolOp>(
  op: Op,
  kind: string,
): CompiledUpstreamBranch<Op> | undefined => {
  if (upstreamRegistry.find(kind)?.pipelines[op] === undefined) {
    return undefined;
  }
  const spec = UPSTREAM_BRANCH_SPECS_BY_OP[op];
  const slot = upstreamBranchSlots.get(op)!;
  return {
    pipeline: slot.get() as CompiledPipeline<
      UpstreamBranchRequest<Op>,
      OperationResponse<Op>,
      UpstreamServices
    >,
    requestKeys: spec.requestKeys,
  };
};

setDynamicUpstreamBranchResolver(getCompiledUpstreamBranch);

export const resetCompiledDataPlaneForTesting = (): void => {
  cachedHttpRoutes.clear();
  for (const slot of Object.values(subRequestSlots)) {
    slot.reset();
  }
  webSocketPipelineSlot.reset();
  webSocketTurnSlot.reset();
  for (const slot of upstreamBranchSlots.values()) {
    slot.reset();
  }
  cachedTargetsVersion = -1;
  cachedTargetsByOp = new Map();
  resetDataPlaneCompileStatsForTesting();
};
