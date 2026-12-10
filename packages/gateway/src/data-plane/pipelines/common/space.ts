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

export interface GatewayBodyBaseRequest {
  'inbound.http.headers': HttpHeaders;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
  aliasRules: AliasRules;
}

export interface GatewayBodyBaseResponse {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
}

export interface GatewayCoreResponse<Op extends UpstreamOp> extends GatewayBodyBaseResponse {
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

// Orthogonal atomic gateway vocabularies composed pairwise-disjointly at
// `compose()` alongside `protocolOpSpaces.<op>` from `@floway-dev/upstream`.
export const inboundHttpSpace: Space<
  InboundHttpRequest,
  InboundHttpResponse,
  GatewayServices
> = defineSpace<InboundHttpRequest, InboundHttpResponse, GatewayServices>();

export const outboundHttpHeadSpace: Space<
  Record<never, never>,
  { 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure> }
> = defineSpace<
  Record<never, never>,
  { 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure> }
>();

export const modelRoutedSpace: Space<{ modelId: string }, Record<never, never>> =
  defineSpace<{ modelId: string }>();

export const streamDeliverySpace: Space<{ delivery: { readonly stream: boolean } }, Record<never, never>> =
  defineSpace<{ delivery: { readonly stream: boolean } }>();

export const chatStreamDeliverySpace: Space<
  { delivery: { readonly stream: boolean; readonly includeUsageChunk: boolean } },
  Record<never, never>
> = defineSpace<{ delivery: { readonly stream: boolean; readonly includeUsageChunk: boolean } }>();

export const completionsDeliverySpace: Space<
  { delivery: { readonly includeUsageChunk: boolean } },
  Record<never, never>
> = defineSpace<{ delivery: { readonly includeUsageChunk: boolean } }>();

export const gatewayBodySpace: Space<
  GatewayBodyBaseRequest,
  GatewayBodyBaseResponse,
  GatewayServices
> = defineSpace<GatewayBodyBaseRequest, GatewayBodyBaseResponse, GatewayServices>();

export const gatewayCandidatesSpace: Space<
  { candidates: readonly GatewayModelCandidate[] },
  Record<never, never>
> = defineSpace<{ candidates: readonly GatewayModelCandidate[] }>();

export const INBOUND_HTTP_REQUEST = {
  'inbound.http.url': required,
  'inbound.http.method': required,
  'inbound.http.headers': required,
  'inbound.http.body': required,
} as const;

export const INBOUND_HTTP_RESPONSE = {
  'inbound.http.head': required,
  'inbound.http.body': required,
} as const;

export const GATEWAY_ALPHA_SEARCH_CORE_REQUEST = {
  'inbound.http.headers': required,
  payload: required,
} as const;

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
