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

export interface GatewayRequest extends InboundHttpRequest {
  stream: boolean;
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
  aliasRules: AliasRules;
}

export interface GatewayResponse extends InboundHttpResponse {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
}

export type GatewayCoreResponse<Op extends UpstreamOp> =
  Pick<GatewayResponse, 'outbound.http.head' | 'outbound.http.dialStartedAt'>
  & { response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>> };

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

// Unified gateway infrastructure vocabulary: inbound HTTP boundaries,
// streaming delivery intent, candidate routing, failover attempt state,
// outbound HTTP head/timing, and `GatewayServices`.
// Key presence for each pipeline (HTTP entry, sub-request, shared peer body,
// or egress arm) is governed by `compose({ request, response })` and verified
// by `compile()`. Additional Space tokens composed alongside `gatewaySpace`
// and `protocolOpSpaces[op]` are reserved strictly for feature- or
// protocol-private keys.
export const gatewaySpace: Space<GatewayRequest, GatewayResponse, GatewayServices> =
  defineSpace<GatewayRequest, GatewayResponse, GatewayServices>();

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
