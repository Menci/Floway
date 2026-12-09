import type { GatewayAuth, GatewayServices } from './services.ts';
import type { TokenUsage, UsageQuantities } from '../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../shared/telemetry/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type Result,
  type Space,
} from '@floway-dev/pipeline';
import type {
  AliasRules,
  HttpRequestBody,
  PricingRuntimeFacts,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpMap,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices };

export interface UsageEntry {
  readonly identity: TelemetryModelIdentity;
  readonly quantities: UsageQuantities;
  readonly pricingFacts: PricingRuntimeFacts;
  readonly dumpTokenUsage: TokenUsage | null;
}

export interface AttemptTarget<TPayload = unknown> {
  readonly candidate: GatewayModelCandidate;
  readonly payload?: TPayload;
}

// Inbound client HTTP traffic and outbound remote HTTP traffic are separate
// directional namespaces (`inbound.http.*` vs `outbound.http.*`) sharing
// identical value primitives.
export interface InboundHttpRequest {
  'inbound.http.url': string;
  'inbound.http.method': string;
  'inbound.http.headers': HttpHeaders;
  'inbound.http.body': HttpRequestBody;
}

export interface InboundHttpResponse {
  'inbound.http.head': HttpResponseHead;
  'inbound.http.body': HttpResponseBody<SseWritableFrame>;
}

export const gatewayHttpBaseSpace: Space<
  InboundHttpRequest,
  InboundHttpResponse,
  GatewayServices
> = defineSpace<InboundHttpRequest, InboundHttpResponse, GatewayServices>();

export type ModelRoutedUpstreamOp = Exclude<UpstreamOp, 'alphaSearch'>;

export interface GatewayHttpResponse<Op extends UpstreamOp> extends InboundHttpResponse {
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
}

export interface GatewayCoreBaseRequest {
  'inbound.http.headers': HttpHeaders;
  candidates: readonly GatewayModelCandidate[];
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
  aliasRules: AliasRules;
}

export interface GatewayCoreResponse<Op extends UpstreamOp> {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
  model: UpstreamModel;
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
}

export type GatewayCoreOutput<Op extends UpstreamOp> =
  Pick<GatewayCoreResponse<Op>, 'outbound.http.head' | 'response'>;

export type GatewayCoreAttemptOutput<Op extends UpstreamOp> =
  GatewayCoreOutput<Op> & { readonly 'outbound.http.dialStartedAt'?: number };

export type GatewayChatCoreOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact';

export interface GatewayHttpExtraRequestMap {
  readonly openaiChatCompletions: {
    modelId: string;
    delivery: { readonly stream: boolean; readonly includeUsageChunk: boolean };
  };
  readonly openaiResponses: {
    modelId: string;
    delivery: { readonly stream: boolean };
  };
  readonly openaiResponsesCompact: { modelId: string };
  readonly anthropicMessages: {
    modelId: string;
    delivery: { readonly stream: boolean };
  };
  readonly anthropicMessagesCountTokens: { modelId: string };
  readonly geminiGenerateContent: {
    modelId: string;
    delivery: { readonly stream: boolean };
  };
  readonly geminiGenerateContentCountTokens: { modelId: string };
  readonly openaiCompletions: {
    modelId: string;
    delivery: { readonly includeUsageChunk: boolean };
  };
  readonly openaiEmbeddings: { modelId: string };
  readonly openaiImagesGenerations: { modelId: string };
  readonly openaiImagesEdits: { modelId: string };
  readonly openaiAudioTranscriptions: { modelId: string };
  readonly rerank: { modelId: string };
  readonly decision: { modelId: string };
  readonly alphaSearch: unknown;
}

export interface GatewayCoreExtraRequestMap {
  readonly openaiChatCompletions: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiChatCompletions']['request']['payload']>[];
  };
  readonly openaiResponses: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiResponses']['request']['payload']>[];
  };
  readonly openaiResponsesCompact: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiResponsesCompact']['request']['payload']>[];
  };
  readonly anthropicMessages: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['anthropicMessages']['request']['payload']>[];
  };
  readonly anthropicMessagesCountTokens: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['anthropicMessagesCountTokens']['request']['payload']>[];
  };
  readonly geminiGenerateContent: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['geminiGenerateContent']['request']['payload']>[];
  };
  readonly geminiGenerateContentCountTokens: {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['geminiGenerateContentCountTokens']['request']['payload']>[];
  };
  readonly openaiCompletions: { modelId: string };
  readonly openaiEmbeddings: { modelId: string };
  readonly openaiImagesGenerations: { modelId: string };
  readonly openaiImagesEdits: { modelId: string };
  readonly openaiAudioTranscriptions: { modelId: string };
  readonly rerank: { modelId: string };
  readonly decision: { modelId: string };
  readonly alphaSearch: unknown;
}

export type GatewayHttpFullRequest<Op extends UpstreamOp> =
  GatewayHttpOpRequest<Op> & UpstreamOpMap[Op]['request'] & GatewayHttpExtraRequestMap[Op];

export type GatewayCoreFullRequest<Op extends UpstreamOp> =
  GatewayCoreOpRequest<Op> & UpstreamOpMap[Op]['request'] & GatewayCoreExtraRequestMap[Op];

export type GatewayHttpSpaceMap = {
  readonly [Op in UpstreamOp]: Space<GatewayHttpFullRequest<Op>, GatewayHttpResponse<Op>, GatewayServices>;
};

export type GatewayCoreSpaceMap = {
  readonly [Op in UpstreamOp]: Space<GatewayCoreFullRequest<Op>, GatewayCoreResponse<Op>, GatewayServices>;
};

const defineHttpOpSpace = <Op extends UpstreamOp>() =>
  defineSpace<GatewayHttpFullRequest<Op>, GatewayHttpResponse<Op>, GatewayServices>();

const defineCoreOpSpace = <Op extends UpstreamOp>() =>
  defineSpace<GatewayCoreFullRequest<Op>, GatewayCoreResponse<Op>, GatewayServices>();

export const gatewayHttpSpaces: GatewayHttpSpaceMap = Object.freeze({
  openaiChatCompletions: defineHttpOpSpace<'openaiChatCompletions'>(),
  openaiResponses: defineHttpOpSpace<'openaiResponses'>(),
  openaiResponsesCompact: defineHttpOpSpace<'openaiResponsesCompact'>(),
  anthropicMessages: defineHttpOpSpace<'anthropicMessages'>(),
  anthropicMessagesCountTokens: defineHttpOpSpace<'anthropicMessagesCountTokens'>(),
  geminiGenerateContent: defineHttpOpSpace<'geminiGenerateContent'>(),
  geminiGenerateContentCountTokens: defineHttpOpSpace<'geminiGenerateContentCountTokens'>(),
  openaiCompletions: defineHttpOpSpace<'openaiCompletions'>(),
  openaiEmbeddings: defineHttpOpSpace<'openaiEmbeddings'>(),
  openaiImagesGenerations: defineHttpOpSpace<'openaiImagesGenerations'>(),
  openaiImagesEdits: defineHttpOpSpace<'openaiImagesEdits'>(),
  openaiAudioTranscriptions: defineHttpOpSpace<'openaiAudioTranscriptions'>(),
  rerank: defineHttpOpSpace<'rerank'>(),
  decision: defineHttpOpSpace<'decision'>(),
  alphaSearch: defineHttpOpSpace<'alphaSearch'>(),
});

export const gatewayCoreSpaces: GatewayCoreSpaceMap = Object.freeze({
  openaiChatCompletions: defineCoreOpSpace<'openaiChatCompletions'>(),
  openaiResponses: defineCoreOpSpace<'openaiResponses'>(),
  openaiResponsesCompact: defineCoreOpSpace<'openaiResponsesCompact'>(),
  anthropicMessages: defineCoreOpSpace<'anthropicMessages'>(),
  anthropicMessagesCountTokens: defineCoreOpSpace<'anthropicMessagesCountTokens'>(),
  geminiGenerateContent: defineCoreOpSpace<'geminiGenerateContent'>(),
  geminiGenerateContentCountTokens: defineCoreOpSpace<'geminiGenerateContentCountTokens'>(),
  openaiCompletions: defineCoreOpSpace<'openaiCompletions'>(),
  openaiEmbeddings: defineCoreOpSpace<'openaiEmbeddings'>(),
  openaiImagesGenerations: defineCoreOpSpace<'openaiImagesGenerations'>(),
  openaiImagesEdits: defineCoreOpSpace<'openaiImagesEdits'>(),
  openaiAudioTranscriptions: defineCoreOpSpace<'openaiAudioTranscriptions'>(),
  rerank: defineCoreOpSpace<'rerank'>(),
  decision: defineCoreOpSpace<'decision'>(),
  alphaSearch: defineCoreOpSpace<'alphaSearch'>(),
});

export interface GatewayHttpOpRequest<Op extends UpstreamOp> extends InboundHttpRequest {
  payload: UpstreamOpMap[Op]['request']['payload'];
}

export interface GatewayModelRoutedHttpRequest<Op extends ModelRoutedUpstreamOp>
  extends GatewayHttpOpRequest<Op> {
  modelId: string;
}

export interface GatewayCoreOpRequest<Op extends UpstreamOp> extends GatewayCoreBaseRequest {
  payload: UpstreamOpMap[Op]['request']['payload'];
}

export interface GatewayModelRoutedCoreRequest<Op extends ModelRoutedUpstreamOp>
  extends GatewayCoreOpRequest<Op> {
  modelId: string;
}

export interface GatewayChatCoreRequest<Op extends GatewayChatCoreOp>
  extends GatewayModelRoutedCoreRequest<Op> {
  attemptTargets: readonly AttemptTarget<UpstreamOpMap[Op]['request']['payload']>[];
}

export const GATEWAY_CORE_REQUEST = {
  'inbound.http.headers': required,
  modelId: required,
  payload: required,
} as const;

export const GATEWAY_ANTHROPIC_CORE_REQUEST = {
  ...GATEWAY_CORE_REQUEST,
  anthropicBeta: required,
} as const;

export const GATEWAY_CORE_RESPONSE = {
  response: required,
  'outbound.http.head': required,
} as const;

type SpaceReq<T> = T extends Space<infer Req, any, any> ? Req : never;
type SpaceRes<T> = T extends Space<any, infer Res, any> ? Res : never;

type VerifyDomainBase<
  Op extends UpstreamOp,
  SpaceMap extends Record<Op, Space<any, any, GatewayServices>>,
  BaseReqMap extends { readonly [K in Op]: unknown },
  BaseResMap extends { readonly [K in Op]: unknown },
> = {
  readonly [K in Op]: SpaceReq<SpaceMap[K]> extends BaseReqMap[K]
    ? (SpaceRes<SpaceMap[K]> extends BaseResMap[K] ? true : never)
    : never;
};

type AssertDomainBase<T extends Record<string, Record<string, true>>> = T;

// Compile-time subtype verification for every concrete op projected through the
// domain-base space accessors below.
export type VerifiedGatewayDomainBaseSpaces = AssertDomainBase<{
  readonly http: VerifyDomainBase<
    UpstreamOp,
    GatewayHttpSpaceMap,
    { readonly [K in UpstreamOp]: GatewayHttpOpRequest<K> },
    { readonly [K in UpstreamOp]: GatewayHttpResponse<K> }
  >;
  readonly modelRoutedHttp: VerifyDomainBase<
    ModelRoutedUpstreamOp,
    GatewayHttpSpaceMap,
    { readonly [K in ModelRoutedUpstreamOp]: GatewayModelRoutedHttpRequest<K> },
    { readonly [K in ModelRoutedUpstreamOp]: GatewayHttpResponse<K> }
  >;
  readonly core: VerifyDomainBase<
    UpstreamOp,
    GatewayCoreSpaceMap,
    { readonly [K in UpstreamOp]: GatewayCoreOpRequest<K> },
    { readonly [K in UpstreamOp]: GatewayCoreResponse<K> }
  >;
  readonly modelRoutedCore: VerifyDomainBase<
    ModelRoutedUpstreamOp,
    GatewayCoreSpaceMap,
    { readonly [K in ModelRoutedUpstreamOp]: GatewayModelRoutedCoreRequest<K> },
    { readonly [K in ModelRoutedUpstreamOp]: GatewayCoreResponse<K> }
  >;
  readonly chatCore: VerifyDomainBase<
    GatewayChatCoreOp,
    GatewayCoreSpaceMap,
    { readonly [K in GatewayChatCoreOp]: GatewayChatCoreRequest<K> },
    { readonly [K in GatewayChatCoreOp]: GatewayCoreResponse<K> }
  >;
}>;

const asDomainBaseSpace = <BaseReq, BaseRes>(
  space: Space<any, any, GatewayServices>,
): Space<BaseReq, BaseRes, GatewayServices> =>
  space as unknown as Space<BaseReq, BaseRes, GatewayServices>;

// Typed domain-base views onto the existing `gatewayHttpSpaces` and
// `gatewayCoreSpaces` singletons so op-generic stages bind directly to the
// centralized domain Spaces while `Op` remains uninstantiated.
export const gatewayHttpSpace = <Op extends UpstreamOp>(
  op: Op,
): Space<GatewayHttpOpRequest<Op>, GatewayHttpResponse<Op>, GatewayServices> =>
  asDomainBaseSpace<GatewayHttpOpRequest<Op>, GatewayHttpResponse<Op>>(gatewayHttpSpaces[op]);

export const gatewayModelRoutedHttpSpace = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
): Space<GatewayModelRoutedHttpRequest<Op>, GatewayHttpResponse<Op>, GatewayServices> =>
  asDomainBaseSpace<GatewayModelRoutedHttpRequest<Op>, GatewayHttpResponse<Op>>(gatewayHttpSpaces[op]);

export const gatewayCoreSpace = <Op extends UpstreamOp>(
  op: Op,
): Space<GatewayCoreOpRequest<Op>, GatewayCoreResponse<Op>, GatewayServices> =>
  asDomainBaseSpace<GatewayCoreOpRequest<Op>, GatewayCoreResponse<Op>>(gatewayCoreSpaces[op]);

export const gatewayModelRoutedCoreSpace = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
): Space<GatewayModelRoutedCoreRequest<Op>, GatewayCoreResponse<Op>, GatewayServices> =>
  asDomainBaseSpace<GatewayModelRoutedCoreRequest<Op>, GatewayCoreResponse<Op>>(gatewayCoreSpaces[op]);

export const gatewayChatCoreSpace = <Op extends GatewayChatCoreOp>(
  op: Op,
): Space<GatewayChatCoreRequest<Op>, GatewayCoreResponse<Op>, GatewayServices> =>
  asDomainBaseSpace<GatewayChatCoreRequest<Op>, GatewayCoreResponse<Op>>(gatewayCoreSpaces[op]);
