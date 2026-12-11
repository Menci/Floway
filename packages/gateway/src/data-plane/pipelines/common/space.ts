import type { GatewayAuth, GatewayServices, GatewayWebSocketServices } from './services.ts';
import type { DumpTargetApi } from '../../../dump/types.ts';
import type { UsageQuantities } from '../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../shared/telemetry/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type Space,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  AliasRules,
  HttpRequestBody,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  HttpResponseBody,
  HttpResponseHead,
  OperationResponse,
  ProtocolOp,
  ProtocolOperationResult,
  ProtocolOpMap,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices, GatewayWebSocketServices };

export interface UsageEntry {
  readonly identity: TelemetryModelIdentity;
  readonly quantities: UsageQuantities;
  readonly serviceTier?: string | null;
}

// Per-attempt cross-protocol translation metadata returned through Space and
// consumed exclusively by `runFailoverStage` once a winning candidate settles.
export interface UpstreamTranslationMeta {
  readonly targetApi: DumpTargetApi;
  readonly errorEnvelope?: {
    readonly status: number;
    readonly headers: ReadonlyArray<readonly [string, string]>;
    readonly body: Uint8Array | null;
  };
}

// Inbound client HTTP traffic and outbound remote HTTP traffic share symmetrical
// 4-key request shapes (`url`/`method`/`headers`/`body`) and single-key response
// shapes (`inbound.http.response` vs `outbound.http.{raw,framed}` / `response`).
export interface InboundHttpRequest {
  'inbound.http.url': string;
  'inbound.http.method': string;
  'inbound.http.headers': HttpHeaders;
  'inbound.http.body': HttpRequestBody;
}

export interface InboundHttpResponseValue {
  readonly head: HttpResponseHead;
  readonly body: HttpResponseBody<SseWritableFrame, AbortedFailure>;
}

export interface InboundHttpResponse {
  'inbound.http.response': InboundHttpResponseValue;
}

// Protocol-agnostic RFC 6455 WebSocket message payload (text or binary).
export type WebSocketMessage =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array };

// Full-duplex WebSocket connection boundary: one upgrade maps to one pipeline
// run whose request carries the HTTP upgrade handshake metadata plus inbound
// `inbound.ws.messages` stream, and whose single-key response carries the 101
// handshake headers plus outbound `messages` stream.
export interface InboundWebSocketRequest {
  'inbound.http.url': string;
  'inbound.http.headers': HttpHeaders;
  'inbound.ws.messages': Stream<WebSocketMessage>;
}

export interface InboundWebSocketResponseValue {
  readonly headers: HttpHeaders;
  readonly messages: Stream<WebSocketMessage>;
}

export interface InboundWebSocketResponse {
  'inbound.ws.response': InboundWebSocketResponseValue;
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
  'outbound.http.dialStartedAt': number;
  upstreamTranslation: UpstreamTranslationMeta;
}

export type GatewayCoreRequest<Op extends ProtocolOp> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'modelId'>
  & ProtocolOpMap[Op]['request'];

export type GatewayCoreOutput<Op extends ProtocolOp> =
  Pick<OperationResponse<Op>, 'response'>;

// Unified gateway infrastructure vocabulary: inbound HTTP boundaries,
// streaming delivery intent, candidate routing, failover attempt state,
// outbound dial timing, translation metadata, and `GatewayServices`.
// Key presence for each pipeline (HTTP entry, sub-request, shared target) is
// governed by `compose({ request, response })` and verified by `compile()`.
// Additional Space tokens composed alongside `gatewaySpace` and
// `protocolOpSpaces[op]` are reserved strictly for protocol-private keys.
export const gatewaySpace: Space<GatewayRequest, GatewayResponse, GatewayServices> =
  defineSpace<GatewayRequest, GatewayResponse, GatewayServices>();

// Connection-scoped WebSocket vocabulary: HTTP upgrade URL/headers plus
// bidirectional WebSocket streams with `GatewayWebSocketServices`.
export const gatewayWebSocketSpace: Space<
  InboundWebSocketRequest,
  InboundWebSocketResponse,
  GatewayWebSocketServices
> = defineSpace<InboundWebSocketRequest, InboundWebSocketResponse, GatewayWebSocketServices>();

export const INBOUND_HTTP_REQUEST = {
  'inbound.http.url': required,
  'inbound.http.method': required,
  'inbound.http.headers': required,
  'inbound.http.body': required,
} as const;

export const INBOUND_HTTP_RESPONSE = {
  'inbound.http.response': required,
} as const;

export const INBOUND_WS_REQUEST = {
  'inbound.http.url': required,
  'inbound.http.headers': required,
  'inbound.ws.messages': required,
} as const;

export const INBOUND_WS_RESPONSE = {
  'inbound.ws.response': required,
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

export const GATEWAY_CORE_RESPONSE = {
  response: required,
} as const;

export const gatewayCoreResponseSlots = <Op extends ProtocolOp>() => ({
  response: required<ProtocolOperationResult<Op>>(),
});
