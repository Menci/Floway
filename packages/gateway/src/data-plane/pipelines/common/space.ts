import type { GatewayAuth, GatewayServices, PipelineRuntimeBindings } from './services.ts';
import type { TokenUsage, UsageQuantities } from '../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../shared/telemetry/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type Result,
  type Space,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  AliasRules,
  BufferedHttpBody,
  HttpRequestBody,
  PricingRuntimeFacts,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  StreamTransportError,
  UpstreamError,
  UpstreamModel,
  UpstreamOk,
  UpstreamOp,
  UpstreamOpRequestFields,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices, PipelineRuntimeBindings };

export type BufferedDownstreamHttpBody =
  | BufferedHttpBody
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array };

export type DownstreamHttpResponseBody =
  | BufferedDownstreamHttpBody
  | { readonly kind: 'sse'; readonly stream: Stream<SseWritableFrame, StreamTransportError> };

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

export interface StreamDelivery {
  readonly stream: boolean;
}

export interface OpenAIChatCompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export interface OpenAICompletionsDelivery {
  readonly includeUsageChunk: boolean;
}

export interface GatewayHttpDeliveryMap {
  readonly anthropicMessages: StreamDelivery;
  readonly geminiGenerateContent: StreamDelivery;
  readonly openaiChatCompletions: OpenAIChatCompletionsDelivery;
  readonly openaiCompletions: OpenAICompletionsDelivery;
  readonly openaiResponses: StreamDelivery;
}

export interface HttpPipelineRequest {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': HttpRequestBody;
}

export interface HttpPipelineResponse {
  'http.head': HttpResponseHead;
  'http.body': DownstreamHttpResponseBody;
}

export const gatewayHttpBaseSpace: Space<
  HttpPipelineRequest,
  HttpPipelineResponse,
  GatewayServices
> = defineSpace<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>();

export type ModelRoutedUpstreamOp = Exclude<UpstreamOp, 'alphaSearch'>;

export interface GatewayHttpOpBaseRequest<Op extends UpstreamOp> extends HttpPipelineRequest {
  payload: UpstreamRequestPayload<Op>;
}

export interface GatewayHttpModelRoutedBaseRequest<Op extends ModelRoutedUpstreamOp>
  extends GatewayHttpOpBaseRequest<Op> {
  modelId: string;
}

export type GatewayHttpModelRoutedRequest<Op extends ModelRoutedUpstreamOp> =
  GatewayHttpModelRoutedBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export type GatewayHttpEdgeRequest<Op extends UpstreamOp> =
  Op extends ModelRoutedUpstreamOp
    ? GatewayHttpModelRoutedRequest<Op>
    : GatewayHttpOpBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export type GatewayHttpOpRequest<Op extends UpstreamOp> =
  Op extends keyof GatewayHttpDeliveryMap
    ? GatewayHttpEdgeRequest<Op> & { delivery: GatewayHttpDeliveryMap[Op] }
    : GatewayHttpEdgeRequest<Op>;

export interface GatewayHttpEdgeResponse<Op extends UpstreamOp> extends HttpPipelineResponse {
  response: Result<UpstreamOk<UpstreamProtocolResponse<Op>>, UpstreamError>;
}

export type GatewayHttpOpSpace<Op extends UpstreamOp> = Space<
  GatewayHttpOpRequest<Op>,
  GatewayHttpEdgeResponse<Op>,
  GatewayServices
>;

export type GatewayHttpSpaceMap = {
  readonly [Op in UpstreamOp]: GatewayHttpOpSpace<Op>;
};

export const gatewayHttpSpaces: GatewayHttpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<GatewayHttpOpRequest<'openaiChatCompletions'>, GatewayHttpEdgeResponse<'openaiChatCompletions'>, GatewayServices>(),
  openaiResponses: defineSpace<GatewayHttpOpRequest<'openaiResponses'>, GatewayHttpEdgeResponse<'openaiResponses'>, GatewayServices>(),
  openaiResponsesCompact: defineSpace<GatewayHttpOpRequest<'openaiResponsesCompact'>, GatewayHttpEdgeResponse<'openaiResponsesCompact'>, GatewayServices>(),
  anthropicMessages: defineSpace<GatewayHttpOpRequest<'anthropicMessages'>, GatewayHttpEdgeResponse<'anthropicMessages'>, GatewayServices>(),
  anthropicMessagesCountTokens: defineSpace<GatewayHttpOpRequest<'anthropicMessagesCountTokens'>, GatewayHttpEdgeResponse<'anthropicMessagesCountTokens'>, GatewayServices>(),
  geminiGenerateContent: defineSpace<GatewayHttpOpRequest<'geminiGenerateContent'>, GatewayHttpEdgeResponse<'geminiGenerateContent'>, GatewayServices>(),
  geminiGenerateContentCountTokens: defineSpace<GatewayHttpOpRequest<'geminiGenerateContentCountTokens'>, GatewayHttpEdgeResponse<'geminiGenerateContentCountTokens'>, GatewayServices>(),
  openaiCompletions: defineSpace<GatewayHttpOpRequest<'openaiCompletions'>, GatewayHttpEdgeResponse<'openaiCompletions'>, GatewayServices>(),
  openaiEmbeddings: defineSpace<GatewayHttpOpRequest<'openaiEmbeddings'>, GatewayHttpEdgeResponse<'openaiEmbeddings'>, GatewayServices>(),
  openaiImagesGenerations: defineSpace<GatewayHttpOpRequest<'openaiImagesGenerations'>, GatewayHttpEdgeResponse<'openaiImagesGenerations'>, GatewayServices>(),
  openaiImagesEdits: defineSpace<GatewayHttpOpRequest<'openaiImagesEdits'>, GatewayHttpEdgeResponse<'openaiImagesEdits'>, GatewayServices>(),
  openaiAudioTranscriptions: defineSpace<GatewayHttpOpRequest<'openaiAudioTranscriptions'>, GatewayHttpEdgeResponse<'openaiAudioTranscriptions'>, GatewayServices>(),
  rerank: defineSpace<GatewayHttpOpRequest<'rerank'>, GatewayHttpEdgeResponse<'rerank'>, GatewayServices>(),
  decision: defineSpace<GatewayHttpOpRequest<'decision'>, GatewayHttpEdgeResponse<'decision'>, GatewayServices>(),
  alphaSearch: defineSpace<GatewayHttpOpRequest<'alphaSearch'>, GatewayHttpEdgeResponse<'alphaSearch'>, GatewayServices>(),
});

export interface GatewayCoreBaseRequest {
  'http.headers': HttpHeaders;
  candidates: readonly GatewayModelCandidate[];
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
  aliasRules: AliasRules;
}

export interface GatewayCoreBaseResponse {
  'http.dialStartedAt': number;
}

export interface GatewayCoreOpBaseRequest<Op extends UpstreamOp> extends GatewayCoreBaseRequest {
  payload: UpstreamRequestPayload<Op>;
}

export interface GatewayCoreModelRoutedBaseRequest<Op extends ModelRoutedUpstreamOp>
  extends GatewayCoreOpBaseRequest<Op> {
  modelId: string;
}

export type GatewayCoreModelRoutedRequest<Op extends ModelRoutedUpstreamOp> =
  GatewayCoreModelRoutedBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export type GatewayCoreOpRequest<Op extends UpstreamOp> =
  Op extends ModelRoutedUpstreamOp
    ? GatewayCoreModelRoutedRequest<Op>
    : GatewayCoreOpBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export interface GatewayCoreOpResponse<Op extends UpstreamOp> extends GatewayCoreBaseResponse {
  response: Result<UpstreamOk<UpstreamProtocolResponse<Op>>, UpstreamError>;
}

export type GatewayChatCoreOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact';

export interface GatewayChatCoreOpBaseRequest<Op extends GatewayChatCoreOp>
  extends GatewayCoreModelRoutedBaseRequest<Op> {
  attemptTargets: readonly AttemptTarget<UpstreamRequestPayload<Op>>[];
}

export type GatewayChatCoreOpRequest<Op extends GatewayChatCoreOp> =
  GatewayChatCoreOpBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export type GatewayCoreRequestFor<Op extends UpstreamOp> = Op extends GatewayChatCoreOp
  ? GatewayChatCoreOpRequest<Op>
  : GatewayCoreOpRequest<Op>;

export type GatewayCoreOpSpace<Op extends UpstreamOp> = Space<
  GatewayCoreRequestFor<Op>,
  GatewayCoreOpResponse<Op>,
  GatewayServices
>;

export type GatewayCoreSpaceMap = {
  readonly [Op in UpstreamOp]: GatewayCoreOpSpace<Op>;
};

export const gatewayCoreSpaces: GatewayCoreSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<GatewayChatCoreOpRequest<'openaiChatCompletions'>, GatewayCoreOpResponse<'openaiChatCompletions'>, GatewayServices>(),
  openaiResponses: defineSpace<GatewayChatCoreOpRequest<'openaiResponses'>, GatewayCoreOpResponse<'openaiResponses'>, GatewayServices>(),
  openaiResponsesCompact: defineSpace<GatewayChatCoreOpRequest<'openaiResponsesCompact'>, GatewayCoreOpResponse<'openaiResponsesCompact'>, GatewayServices>(),
  anthropicMessages: defineSpace<GatewayChatCoreOpRequest<'anthropicMessages'>, GatewayCoreOpResponse<'anthropicMessages'>, GatewayServices>(),
  anthropicMessagesCountTokens: defineSpace<GatewayChatCoreOpRequest<'anthropicMessagesCountTokens'>, GatewayCoreOpResponse<'anthropicMessagesCountTokens'>, GatewayServices>(),
  geminiGenerateContent: defineSpace<GatewayChatCoreOpRequest<'geminiGenerateContent'>, GatewayCoreOpResponse<'geminiGenerateContent'>, GatewayServices>(),
  geminiGenerateContentCountTokens: defineSpace<GatewayChatCoreOpRequest<'geminiGenerateContentCountTokens'>, GatewayCoreOpResponse<'geminiGenerateContentCountTokens'>, GatewayServices>(),
  openaiCompletions: defineSpace<GatewayCoreOpRequest<'openaiCompletions'>, GatewayCoreOpResponse<'openaiCompletions'>, GatewayServices>(),
  openaiEmbeddings: defineSpace<GatewayCoreOpRequest<'openaiEmbeddings'>, GatewayCoreOpResponse<'openaiEmbeddings'>, GatewayServices>(),
  openaiImagesGenerations: defineSpace<GatewayCoreOpRequest<'openaiImagesGenerations'>, GatewayCoreOpResponse<'openaiImagesGenerations'>, GatewayServices>(),
  openaiImagesEdits: defineSpace<GatewayCoreOpRequest<'openaiImagesEdits'>, GatewayCoreOpResponse<'openaiImagesEdits'>, GatewayServices>(),
  openaiAudioTranscriptions: defineSpace<GatewayCoreOpRequest<'openaiAudioTranscriptions'>, GatewayCoreOpResponse<'openaiAudioTranscriptions'>, GatewayServices>(),
  rerank: defineSpace<GatewayCoreOpRequest<'rerank'>, GatewayCoreOpResponse<'rerank'>, GatewayServices>(),
  decision: defineSpace<GatewayCoreOpRequest<'decision'>, GatewayCoreOpResponse<'decision'>, GatewayServices>(),
  alphaSearch: defineSpace<GatewayCoreOpRequest<'alphaSearch'>, GatewayCoreOpResponse<'alphaSearch'>, GatewayServices>(),
});

export const GATEWAY_CORE_REQUEST = {
  'http.headers': required,
  modelId: required,
  payload: required,
} as const;

export const GATEWAY_ANTHROPIC_CORE_REQUEST = {
  ...GATEWAY_CORE_REQUEST,
  anthropicBeta: required,
} as const;

export const GATEWAY_CORE_RESPONSE = {
  response: required,
} as const;
