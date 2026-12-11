import type { GatewayAuth, GatewayServices, GatewayWebSocketServices } from './services.ts';
import type { DumpTargetApi } from '../../../dump/types.ts';
import type { UsageQuantities } from '../../../repo/types.ts';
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
  HttpRequestBody,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OperationResponse,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolResponse,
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

// Inbound client HTTP traffic and outbound remote HTTP traffic are separate
// directional namespaces (`inbound.http.*` and `outbound.http.*`) sharing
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

// Protocol-agnostic RFC 6455 WebSocket message payload (text or binary).
export type WebSocketMessage =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array };

// Full-duplex WebSocket connection boundary: one upgrade maps to one pipeline
// run whose request and response share the same `inbound.ws.messages` stream
// shape alongside the HTTP upgrade handshake metadata.
export interface InboundWebSocketRequest {
  'inbound.http.url': string;
  'inbound.http.headers': HttpHeaders;
  'inbound.ws.messages': Stream<WebSocketMessage>;
}

export interface InboundWebSocketResponse {
  'inbound.ws.messages': Stream<WebSocketMessage>;
}

export interface GatewayRequest extends InboundHttpRequest {
  stream: boolean;
  includeUsage: boolean;
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
  aliasRules: AliasRules;
}

export interface GatewayResponse extends InboundHttpResponse {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
  usageEntries: readonly UsageEntry[];
  upstreamTranslation: UpstreamTranslationMeta;
}

export type GatewayCoreRequest<Op extends ProtocolOp> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'modelId'>
  & ProtocolOpMap[Op]['request'];

export type GatewayCoreOutput<Op extends ProtocolOp> =
  Pick<OperationResponse<Op>, 'outbound.http.head' | 'response'>;

// Unified gateway infrastructure vocabulary: inbound HTTP boundaries,
// streaming delivery intent, candidate routing, failover attempt state,
// outbound HTTP head/timing, metering entries, and `GatewayServices`.
// Key presence for each pipeline (HTTP entry, sub-request, shared target) is governed by `compose({ request, response })` and verified
// by `compile()`. Additional Space tokens composed alongside `gatewaySpace`
// and `protocolOpSpaces[op]` are reserved strictly for protocol-private keys.
export const gatewaySpace: Space<GatewayRequest, GatewayResponse, GatewayServices> =
  defineSpace<GatewayRequest, GatewayResponse, GatewayServices>();

// Connection-scoped WebSocket vocabulary: HTTP upgrade URL/headers plus
// bidirectional `inbound.ws.messages` stream with `GatewayWebSocketServices`.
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
  'inbound.http.head': required,
  'inbound.http.body': required,
} as const;

export const INBOUND_WS_REQUEST = {
  'inbound.http.url': required,
  'inbound.http.headers': required,
  'inbound.ws.messages': required,
} as const;

export const INBOUND_WS_RESPONSE = {
  'inbound.ws.messages': required,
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
  'outbound.http.head': required,
} as const;

export const gatewayCoreResponseSlots = <Op extends ProtocolOp>() => ({
  response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
  'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
});
