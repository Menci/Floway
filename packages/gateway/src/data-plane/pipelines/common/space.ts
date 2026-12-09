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

const defineHttpOpSpace = <Op extends UpstreamOp, ExtraReq = unknown>() =>
  defineSpace<
    InboundHttpRequest & UpstreamOpMap[Op]['request'] & ExtraReq,
    GatewayHttpResponse<Op>,
    GatewayServices
  >();

const defineCoreOpSpace = <Op extends UpstreamOp, ExtraReq = unknown>() =>
  defineSpace<
    GatewayCoreBaseRequest & UpstreamOpMap[Op]['request'] & ExtraReq,
    GatewayCoreResponse<Op>,
    GatewayServices
  >();

export const gatewayHttpSpaces = Object.freeze({
  openaiChatCompletions: defineHttpOpSpace<'openaiChatCompletions', {
    modelId: string;
    delivery: { readonly stream: boolean; readonly includeUsageChunk: boolean };
  }>(),
  openaiResponses: defineHttpOpSpace<'openaiResponses', {
    modelId: string;
    delivery: { readonly stream: boolean };
  }>(),
  openaiResponsesCompact: defineHttpOpSpace<'openaiResponsesCompact', { modelId: string }>(),
  anthropicMessages: defineHttpOpSpace<'anthropicMessages', {
    modelId: string;
    delivery: { readonly stream: boolean };
  }>(),
  anthropicMessagesCountTokens: defineHttpOpSpace<'anthropicMessagesCountTokens', { modelId: string }>(),
  geminiGenerateContent: defineHttpOpSpace<'geminiGenerateContent', {
    modelId: string;
    delivery: { readonly stream: boolean };
  }>(),
  geminiGenerateContentCountTokens: defineHttpOpSpace<'geminiGenerateContentCountTokens', { modelId: string }>(),
  openaiCompletions: defineHttpOpSpace<'openaiCompletions', {
    modelId: string;
    delivery: { readonly includeUsageChunk: boolean };
  }>(),
  openaiEmbeddings: defineHttpOpSpace<'openaiEmbeddings', { modelId: string }>(),
  openaiImagesGenerations: defineHttpOpSpace<'openaiImagesGenerations', { modelId: string }>(),
  openaiImagesEdits: defineHttpOpSpace<'openaiImagesEdits', { modelId: string }>(),
  openaiAudioTranscriptions: defineHttpOpSpace<'openaiAudioTranscriptions', { modelId: string }>(),
  rerank: defineHttpOpSpace<'rerank', { modelId: string }>(),
  decision: defineHttpOpSpace<'decision', { modelId: string }>(),
  alphaSearch: defineHttpOpSpace<'alphaSearch'>(),
});

export const gatewayCoreSpaces = Object.freeze({
  openaiChatCompletions: defineCoreOpSpace<'openaiChatCompletions', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiChatCompletions']['request']['payload']>[];
  }>(),
  openaiResponses: defineCoreOpSpace<'openaiResponses', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiResponses']['request']['payload']>[];
  }>(),
  openaiResponsesCompact: defineCoreOpSpace<'openaiResponsesCompact', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['openaiResponsesCompact']['request']['payload']>[];
  }>(),
  anthropicMessages: defineCoreOpSpace<'anthropicMessages', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['anthropicMessages']['request']['payload']>[];
  }>(),
  anthropicMessagesCountTokens: defineCoreOpSpace<'anthropicMessagesCountTokens', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['anthropicMessagesCountTokens']['request']['payload']>[];
  }>(),
  geminiGenerateContent: defineCoreOpSpace<'geminiGenerateContent', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['geminiGenerateContent']['request']['payload']>[];
  }>(),
  geminiGenerateContentCountTokens: defineCoreOpSpace<'geminiGenerateContentCountTokens', {
    modelId: string;
    attemptTargets: readonly AttemptTarget<UpstreamOpMap['geminiGenerateContentCountTokens']['request']['payload']>[];
  }>(),
  openaiCompletions: defineCoreOpSpace<'openaiCompletions', { modelId: string }>(),
  openaiEmbeddings: defineCoreOpSpace<'openaiEmbeddings', { modelId: string }>(),
  openaiImagesGenerations: defineCoreOpSpace<'openaiImagesGenerations', { modelId: string }>(),
  openaiImagesEdits: defineCoreOpSpace<'openaiImagesEdits', { modelId: string }>(),
  openaiAudioTranscriptions: defineCoreOpSpace<'openaiAudioTranscriptions', { modelId: string }>(),
  rerank: defineCoreOpSpace<'rerank', { modelId: string }>(),
  decision: defineCoreOpSpace<'decision', { modelId: string }>(),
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
