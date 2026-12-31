// `dispatch-upstream` reads `upstreamRegistry` at `compile()` time so
// `gateway/data-plane` stays statically decoupled from concrete upstream
// packages. All production pipeline compilation funnels through `compileGraph`
// here, cached by exact dependency: active route plugin anchors plus the
// specific `(op -> targets)` maps baked into `scope.to` during compilation.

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
  EMPTY_ROUTE_PLUGIN_ANCHORS,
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
  toRouteSplicedSteps,
  type PipelineStageSnapshot,
  type RegisteredPluginPipelineStage,
  type RoutePluginAnchors,
  type RouteSplicedStep,
} from './plugins/contracts.ts';
import { pipelineStageRegistry } from './plugins/registry.ts';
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
  DATA_PLANE_PIPELINE_ROUTE_KEYS,
  type DataPlanePipelineRouteKey,
} from '@floway-dev/gateway-plugins-shared';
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
  | 'preflight-upstream'
  | 'preflight-stage-standalone';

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
  'preflight-stage-standalone': 0,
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

const sameStepArray = (left: readonly RouteSplicedStep[], right: readonly RouteSplicedStep[]): boolean =>
  left === right || (left.length === right.length && left.every((step, i) => step === right[i]));

const sameRouteAnchors = (left: RoutePluginAnchors, right: RoutePluginAnchors): boolean =>
  left === right || (
    sameStepArray(left.beforeReadBody, right.beforeReadBody)
    && sameStepArray(left.afterParse, right.afterParse)
    && sameStepArray(left.afterRouting, right.afterRouting)
    && sameStepArray(left.perAttempt, right.perAttempt)
  );

type PreflightOpSpace = Space<
  { readonly payload: unknown; readonly action: unknown; readonly anthropicBeta: unknown },
  { readonly response: unknown }
>;

type BranchRequests = {
  readonly [Op in ProtocolOp]: Record<keyof UpstreamBranchRequest<Op>, typeof required>;
};

const standardRequest = { ...UPSTREAM_REQUEST, 'inbound.http.headers': required } as const;
const anthropicRequest = { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required } as const;
const branchRequests = {
  openaiChatCompletions: standardRequest,
  openaiResponses: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'inbound.http.headers': required },
  openaiResponsesInputTokens: standardRequest,
  anthropicMessages: anthropicRequest,
  anthropicMessagesCountTokens: anthropicRequest,
  geminiGenerateContent: standardRequest,
  geminiGenerateContentCountTokens: standardRequest,
  openaiCompletions: standardRequest,
  openaiEmbeddings: standardRequest,
  openaiImagesGenerations: standardRequest,
  openaiImagesEdits: standardRequest,
  openaiAudioSpeech: standardRequest,
  openaiAudioTranscriptions: standardRequest,
  rerank: standardRequest,
  decision: standardRequest,
  alphaSearch: standardRequest,
} as const satisfies BranchRequests;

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
    request: branchRequests[op],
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
} as const satisfies Readonly<Record<DataPlanePipelineRouteKey, GatewayHttpRoute>>;

export const getHttpRouteHostErrorRenderer = (
  routeKey: DataPlanePipelineRouteKey,
): HostErrorRenderer => HTTP_ROUTES[routeKey].renderHostError;

const buildRouteAnchors = (
  routeKey: DataPlanePipelineRouteKey,
  snapshot: PipelineStageSnapshot,
): RoutePluginAnchors => {
  const beforeReadBody = snapshot.getStagesFor(routeKey, 'before-read-body');
  const afterParse = snapshot.getStagesFor(routeKey, 'after-parse');
  const afterRouting = snapshot.getStagesFor(routeKey, 'after-routing');
  const perAttempt = snapshot.getStagesFor(routeKey, 'per-attempt');
  if (
    beforeReadBody.length === 0
    && afterParse.length === 0
    && afterRouting.length === 0
    && perAttempt.length === 0
  ) {
    return EMPTY_ROUTE_PLUGIN_ANCHORS;
  }
  return {
    beforeReadBody: toRouteSplicedSteps(beforeReadBody.map(entry => entry.step)),
    afterParse: toRouteSplicedSteps(afterParse.map(entry => entry.step)),
    afterRouting: toRouteSplicedSteps(afterRouting.map(entry => entry.step)),
    perAttempt: toRouteSplicedSteps(perAttempt.map(entry => entry.step)),
  };
};

const compileHttpRoute = (
  routeKey: DataPlanePipelineRouteKey,
  anchors: RoutePluginAnchors,
  kind: 'http-route' | 'preflight-stage-standalone',
): {
  readonly compiled: CompiledGatewayHttpRoute;
  readonly bakedOps: BakedUpstreamOpTargets;
} => {
  const route = HTTP_ROUTES[routeKey];
  const { compiled: entry, bakedOps } = compileGraph(kind, routeKey, route.buildPipeline(anchors));
  return {
    compiled: {
      entry,
      renderHostError: route.renderHostError,
    },
    bakedOps,
  };
};

interface CachedCompilation<T> {
  readonly compiled: T;
  readonly bakedOps: BakedUpstreamOpTargets;
  upstreamVersion: number;
}

interface CachedHttpRoute extends CachedCompilation<CompiledGatewayHttpRoute> {
  readonly anchors: RoutePluginAnchors;
  stageVersion: number;
}

// Dynamic dispatch skips the baked targets check. Keep the original version
// until a static caller has actually validated those targets.
const canReuse = (
  entry: CachedCompilation<unknown>,
  version: number,
  options?: CompiledPipelineOptions,
): boolean => {
  if (options?.dynamicUpstreamDispatch === true || entry.upstreamVersion === version) return true;
  if (!sameBakedUpstreamOps(entry.bakedOps)) return false;
  entry.upstreamVersion = version;
  return true;
};

// Retain stage-free baseline compilations across plugin activations so
// disabling or evicting a stage plugin restores the route with zero recompiles.
const baselineHttpRoutes = new Map<DataPlanePipelineRouteKey, CachedHttpRoute>();
const activeHttpRoutes = new Map<DataPlanePipelineRouteKey, CachedHttpRoute>();

export const getCompiledHttpRoute = (
  routeKey: DataPlanePipelineRouteKey,
  options?: CompiledPipelineOptions,
): CompiledGatewayHttpRoute => {
  const stageVersion = pipelineStageRegistry.getVersion();
  const upstreamVersion = upstreamRegistry.getVersion();
  const active = activeHttpRoutes.get(routeKey);
  const anchors = active?.stageVersion === stageVersion
    ? active.anchors
    : buildRouteAnchors(routeKey, pipelineStageRegistry.snapshot());
  const baseline = anchors === EMPTY_ROUTE_PLUGIN_ANCHORS;
  const cached = baseline && active?.anchors !== anchors ? baselineHttpRoutes.get(routeKey) : active;
  if (cached && sameRouteAnchors(cached.anchors, anchors) && canReuse(cached, upstreamVersion, options)) {
    cached.stageVersion = stageVersion;
    if (cached !== active) activeHttpRoutes.set(routeKey, cached);
    return cached.compiled;
  }

  const entry = { ...compileHttpRoute(routeKey, anchors, 'http-route'), anchors, stageVersion, upstreamVersion };
  if (baseline) baselineHttpRoutes.set(routeKey, entry);
  activeHttpRoutes.set(routeKey, entry);
  return entry.compiled;
};

export interface PluginPipelineStageCompileFailure {
  readonly routeKey: DataPlanePipelineRouteKey;
  readonly error: unknown;
}

export interface PluginPipelineStageValidationResult {
  readonly failures: readonly PluginPipelineStageCompileFailure[];
  adopt(): void;
}

export const validatePluginPipelineStagesForDataPlane = (
  pluginId: string,
  candidateStages: readonly RegisteredPluginPipelineStage[],
): PluginPipelineStageValidationResult => {
  if (candidateStages.length === 0) {
    return { failures: [], adopt: () => {} };
  }

  const affectedRouteSet = new Set(candidateStages.flatMap(stage => stage.routes ?? DATA_PLANE_PIPELINE_ROUTE_KEYS));

  // Validate every affected route against both the merged overlay (catching
  // cross-plugin consume conflicts and producing the adoptable active graph)
  // and the plugin's standalone overlay whenever other plugins also contribute
  // to that route (preventing hidden dependence on another plugin's `provides`).
  const upstreamVersion = upstreamRegistry.getVersion();
  const standaloneSnapshot = pipelineStageRegistry.standaloneOverlay(candidateStages);
  const mergedSnapshot = pipelineStageRegistry.withCandidateOverlay(pluginId, candidateStages);
  const failures: PluginPipelineStageCompileFailure[] = [];
  const stagedRoutes = new Map<DataPlanePipelineRouteKey, Omit<CachedHttpRoute, 'stageVersion'>>();

  for (const routeKey of DATA_PLANE_PIPELINE_ROUTE_KEYS) {
    if (!affectedRouteSet.has(routeKey)) continue;
    const standaloneAnchors = buildRouteAnchors(routeKey, standaloneSnapshot);
    const mergedAnchors = buildRouteAnchors(routeKey, mergedSnapshot);
    try {
      const merged = compileHttpRoute(routeKey, mergedAnchors, 'http-route');
      if (!sameRouteAnchors(standaloneAnchors, mergedAnchors)) {
        compileHttpRoute(routeKey, standaloneAnchors, 'preflight-stage-standalone');
      }
      stagedRoutes.set(routeKey, { ...merged, anchors: mergedAnchors, upstreamVersion });
    } catch (error) {
      failures.push({ routeKey, error });
    }
  }

  return {
    failures,
    adopt: (): void => {
      if (failures.length > 0) return;
      const stageVersion = pipelineStageRegistry.getVersion();
      for (const [routeKey, staged] of stagedRoutes) {
        activeHttpRoutes.set(routeKey, { ...staged, stageVersion });
      }
    },
  };
};

const createCompiledSlot = <Req, Res, S>(
  kind: DataPlaneCompileKind,
  target: string,
  pipeline: Pipeline<Req, Res, S>,
) => {
  let entry: CachedCompilation<CompiledPipeline<Req, Res, S>> | null = null;
  return {
    get: (options?: CompiledPipelineOptions): CompiledPipeline<Req, Res, S> => {
      const upstreamVersion = upstreamRegistry.getVersion();
      if (!entry || !canReuse(entry, upstreamVersion, options)) {
        entry = { ...compileGraph(kind, target, pipeline), upstreamVersion };
      }
      return entry.compiled;
    },
    reset: (): void => {
      entry = null;
    },
  };
};

const subRequestSlots = {
  alphaSearch: createCompiledSlot('sub-request', 'alphaSearch', alphaSearchSubRequestPipeline),
  decision: createCompiledSlot('sub-request', 'decision', decisionSubRequestPipeline),
  openaiChatCompletions: createCompiledSlot('sub-request', 'openaiChatCompletions', openaiChatCompletionsSubRequestPipeline),
  openaiImagesEdits: createCompiledSlot('sub-request', 'openaiImagesEdits', openaiImagesEditsSubRequestPipeline),
  openaiImagesGenerations: createCompiledSlot('sub-request', 'openaiImagesGenerations', openaiImagesGenerationsSubRequestPipeline),
};

export type SubRequestPipelineKey = keyof typeof subRequestSlots;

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

const upstreamBranchSpec = <Op extends ProtocolOp>(op: Op) => ({
  spaces: [upstreamSpace, protocolOpSpaces[op]],
  request: branchRequests[op],
  response: OPERATION_RESPONSE,
  stages: [createUpstreamBranchDispatchStage(op)],
} as const);

const upstreamBranches: { [Op in ProtocolOp]: UpstreamPipeline<Op> } = {
  openaiChatCompletions: compose({
    name: 'gateway:openai-chat-completions:upstream-branch',
    ...upstreamBranchSpec('openaiChatCompletions'),
  }),
  openaiResponses: compose({
    name: 'gateway:openai-responses:upstream-branch',
    ...upstreamBranchSpec('openaiResponses'),
  }),
  openaiResponsesInputTokens: compose({
    name: 'gateway:openai-responses-input-tokens:upstream-branch',
    ...upstreamBranchSpec('openaiResponsesInputTokens'),
  }),
  anthropicMessages: compose({
    name: 'gateway:anthropic-messages:upstream-branch',
    ...upstreamBranchSpec('anthropicMessages'),
  }),
  anthropicMessagesCountTokens: compose({
    name: 'gateway:anthropic-messages-count-tokens:upstream-branch',
    ...upstreamBranchSpec('anthropicMessagesCountTokens'),
  }),
  geminiGenerateContent: compose({
    name: 'gateway:gemini-generate-content:upstream-branch',
    ...upstreamBranchSpec('geminiGenerateContent'),
  }),
  geminiGenerateContentCountTokens: compose({
    name: 'gateway:gemini-generate-content-count-tokens:upstream-branch',
    ...upstreamBranchSpec('geminiGenerateContentCountTokens'),
  }),
  openaiCompletions: compose({
    name: 'gateway:openai-completions:upstream-branch',
    ...upstreamBranchSpec('openaiCompletions'),
  }),
  openaiEmbeddings: compose({
    name: 'gateway:openai-embeddings:upstream-branch',
    ...upstreamBranchSpec('openaiEmbeddings'),
  }),
  openaiImagesGenerations: compose({
    name: 'gateway:openai-images-generations:upstream-branch',
    ...upstreamBranchSpec('openaiImagesGenerations'),
  }),
  openaiImagesEdits: compose({
    name: 'gateway:openai-images-edits:upstream-branch',
    ...upstreamBranchSpec('openaiImagesEdits'),
  }),
  openaiAudioSpeech: compose({
    name: 'gateway:openai-audio-speech:upstream-branch',
    ...upstreamBranchSpec('openaiAudioSpeech'),
  }),
  openaiAudioTranscriptions: compose({
    name: 'gateway:openai-audio-transcriptions:upstream-branch',
    ...upstreamBranchSpec('openaiAudioTranscriptions'),
  }),
  rerank: compose({
    name: 'gateway:rerank:upstream-branch',
    ...upstreamBranchSpec('rerank'),
  }),
  decision: compose({
    name: 'gateway:decision:upstream-branch',
    ...upstreamBranchSpec('decision'),
  }),
  alphaSearch: compose({
    name: 'gateway:alpha-search:upstream-branch',
    ...upstreamBranchSpec('alphaSearch'),
  }),
};

const createBranchSlot = <Op extends ProtocolOp>(op: Op) => {
  const pipeline: UpstreamPipeline<Op> = upstreamBranches[op];
  return {
    ...createCompiledSlot('upstream-branch', op, pipeline),
    requestKeys: Object.freeze(Object.keys(branchRequests[op])),
  };
};

const upstreamBranchSlots = new Map(
  (Object.keys(upstreamBranches) as ProtocolOp[]).map(op => [op, createBranchSlot(op)]),
);

const getCompiledUpstreamBranch = <Op extends ProtocolOp>(
  op: Op,
  kind: string,
): CompiledUpstreamBranch<Op> | undefined => {
  if (upstreamRegistry.find(kind)?.pipelines[op] === undefined) return undefined;
  const slot = upstreamBranchSlots.get(op)!;
  return { pipeline: slot.get() as CompiledUpstreamBranch<Op>['pipeline'], requestKeys: slot.requestKeys };
};

setDynamicUpstreamBranchResolver(getCompiledUpstreamBranch);

export const resetCompiledDataPlaneForTesting = (): void => {
  baselineHttpRoutes.clear();
  activeHttpRoutes.clear();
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
