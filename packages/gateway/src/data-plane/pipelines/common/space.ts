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

interface GatewayHttpOpResponse<Op extends UpstreamOp> {
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
}

export interface GatewayHttpResponse<Op extends UpstreamOp> extends InboundHttpResponse, GatewayHttpOpResponse<Op> {}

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
  readonly alphaSearch: Record<never, never>;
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
  readonly alphaSearch: Record<never, never>;
}

export type GatewayHttpSpaceMap = {
  readonly [Op in UpstreamOp]: Space<
    InboundHttpRequest & UpstreamOpMap[Op]['request'] & GatewayHttpExtraRequestMap[Op],
    GatewayHttpResponse<Op>,
    GatewayServices
  >;
};

export type GatewayCoreSpaceMap = {
  readonly [Op in UpstreamOp]: Space<
    GatewayCoreBaseRequest & UpstreamOpMap[Op]['request'] & GatewayCoreExtraRequestMap[Op],
    GatewayCoreResponse<Op>,
    GatewayServices
  >;
};

const defineCoreOpSpace = <Op extends UpstreamOp>() =>
  defineSpace<
    GatewayCoreBaseRequest & UpstreamOpMap[Op]['request'] & GatewayCoreExtraRequestMap[Op],
    GatewayCoreResponse<Op>,
    GatewayServices
  >();

export const gatewayHttpSpaces: GatewayHttpSpaceMap = Object.freeze({
  openaiChatCompletions: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiChatCompletions']['request'] & GatewayHttpExtraRequestMap['openaiChatCompletions'],
    GatewayHttpOpResponse<'openaiChatCompletions'>
  >(),
  openaiResponses: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiResponses']['request'] & GatewayHttpExtraRequestMap['openaiResponses'],
    GatewayHttpOpResponse<'openaiResponses'>
  >(),
  openaiResponsesCompact: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiResponsesCompact']['request'] & GatewayHttpExtraRequestMap['openaiResponsesCompact'],
    GatewayHttpOpResponse<'openaiResponsesCompact'>
  >(),
  anthropicMessages: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['anthropicMessages']['request'] & GatewayHttpExtraRequestMap['anthropicMessages'],
    GatewayHttpOpResponse<'anthropicMessages'>
  >(),
  anthropicMessagesCountTokens: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['anthropicMessagesCountTokens']['request'] & GatewayHttpExtraRequestMap['anthropicMessagesCountTokens'],
    GatewayHttpOpResponse<'anthropicMessagesCountTokens'>
  >(),
  geminiGenerateContent: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['geminiGenerateContent']['request'] & GatewayHttpExtraRequestMap['geminiGenerateContent'],
    GatewayHttpOpResponse<'geminiGenerateContent'>
  >(),
  geminiGenerateContentCountTokens: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['geminiGenerateContentCountTokens']['request'] & GatewayHttpExtraRequestMap['geminiGenerateContentCountTokens'],
    GatewayHttpOpResponse<'geminiGenerateContentCountTokens'>
  >(),
  openaiCompletions: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiCompletions']['request'] & GatewayHttpExtraRequestMap['openaiCompletions'],
    GatewayHttpOpResponse<'openaiCompletions'>
  >(),
  openaiEmbeddings: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiEmbeddings']['request'] & GatewayHttpExtraRequestMap['openaiEmbeddings'],
    GatewayHttpOpResponse<'openaiEmbeddings'>
  >(),
  openaiImagesGenerations: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiImagesGenerations']['request'] & GatewayHttpExtraRequestMap['openaiImagesGenerations'],
    GatewayHttpOpResponse<'openaiImagesGenerations'>
  >(),
  openaiImagesEdits: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiImagesEdits']['request'] & GatewayHttpExtraRequestMap['openaiImagesEdits'],
    GatewayHttpOpResponse<'openaiImagesEdits'>
  >(),
  openaiAudioTranscriptions: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['openaiAudioTranscriptions']['request'] & GatewayHttpExtraRequestMap['openaiAudioTranscriptions'],
    GatewayHttpOpResponse<'openaiAudioTranscriptions'>
  >(),
  rerank: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['rerank']['request'] & GatewayHttpExtraRequestMap['rerank'],
    GatewayHttpOpResponse<'rerank'>
  >(),
  decision: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['decision']['request'] & GatewayHttpExtraRequestMap['decision'],
    GatewayHttpOpResponse<'decision'>
  >(),
  alphaSearch: gatewayHttpBaseSpace.extend<
    UpstreamOpMap['alphaSearch']['request'] & GatewayHttpExtraRequestMap['alphaSearch'],
    GatewayHttpOpResponse<'alphaSearch'>
  >(),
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
