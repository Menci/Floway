import type { GatewayAuth, GatewayServices, GatewayWebSocketServices } from './services.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { DumpTargetApi, MeteredModelIdentity, UsageQuantities } from '@floway-dev/gateway-contracts';
import type { WebSocketMessage } from '@floway-dev/http';
import {
  defineSpace,
  optional,
  required,
  type HttpHeaders,
  type RequiredSlot,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  HttpMultipartPart,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
  OperationOk,
  OperationResponse,
  ProtocolOp,
  ProtocolOperationResult,
  ProtocolOpMap,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices, GatewayWebSocketServices };

export interface UsageEntry {
  readonly identity: MeteredModelIdentity;
  readonly quantities: UsageQuantities;
  readonly serviceTier?: string | null;
}

// Per-attempt response metadata emitted by cross-protocol translation branches
// and consumed by `applyTranslationDumpStage` above `runFailoverStage` so only
// the winning attempt stamps the request dump.
export interface UpstreamTranslationMeta {
  readonly targetApi: DumpTargetApi;
  readonly errorEnvelope?: {
    readonly status: number;
    readonly headers: ReadonlyArray<readonly [string, string]>;
    readonly body: Uint8Array | null;
  };
}

export interface InboundHttpBodyReadError {
  readonly kind: 'read_error';
  readonly error: unknown;
}

export type InboundHttpRawBody = Stream<Uint8Array, InboundHttpBodyReadError> | null;

export type InboundHttpRequestBody =
  | { readonly kind: 'none' }
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'invalid-json' }
  | { readonly kind: 'multipart'; readonly parts: readonly HttpMultipartPart[] }
  | { readonly kind: 'invalid-multipart' };

// Inbound HTTP entry boundary: `inbound.http.raw` carries the lazy request
// byte stream that `read-http-request` consumes into `inbound.http.body`
// before protocol-specific `parse-http` runs; `inbound.http.response` carries
// the wire-byte response to the HTTP host opposite `outbound.http.response`.
export interface InboundHttpRequest {
  'inbound.http.url': string;
  'inbound.http.method': string;
  'inbound.http.headers': HttpHeaders;
  'inbound.http.raw': InboundHttpRawBody;
}

export type InboundProtocolResponse = Result<OperationOk<unknown>, OperationError<unknown>>;

export interface InboundHttpGatewayErrorBody {
  readonly kind: 'gateway_error';
  readonly message: string;
}

export type InboundHttpResponseBody =
  | Uint8Array
  | Stream<Uint8Array, HttpTransportFailure>
  | InboundHttpGatewayErrorBody
  | null;

export interface InboundHttpResponseValue {
  readonly head: HttpResponseHead;
  readonly body: InboundHttpResponseBody;
}

export interface InboundHttpResponse {
  'inbound.http.response': InboundHttpResponseValue;
}

export interface InboundHttpBufferedResponseValue {
  readonly head: HttpResponseHead;
  readonly body: Uint8Array | null;
}

export interface InboundHttpBufferedResponse {
  readonly 'inbound.http.response': InboundHttpBufferedResponseValue;
}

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
  'inbound.http.maxBodyBytes': number;
  'inbound.http.body': InboundHttpRequestBody;
  stream: boolean;
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  candidate: GatewayModelCandidate;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

interface GatewayResponse extends InboundHttpResponse {
  'inbound.response': InboundProtocolResponse;
  'inbound.http.earlyStreamCommitted': boolean;
  'outbound.dialStartedAt': number;
  upstreamTranslation: UpstreamTranslationMeta;
}

export type GatewayCoreOutput<Op extends ProtocolOp> =
  Pick<OperationResponse<Op>, 'response'>;

// Unified gateway infrastructure vocabulary: inbound HTTP boundaries,
// candidate routing, failover attempt state, outbound dial timing, and
// `GatewayServices`.
// Key presence for each pipeline (HTTP entry, sub-request, shared target) is
// governed by `compose({ request, response })` and verified by `compile()`.
// Additional Space tokens composed alongside `gatewaySpace` and
// `protocolOpSpaces[op]` are reserved strictly for protocol-private keys.
export const gatewaySpace = defineSpace<GatewayRequest, GatewayResponse, GatewayServices>();

// Connection-scoped WebSocket vocabulary: HTTP upgrade URL/headers plus
// bidirectional WebSocket streams with `GatewayWebSocketServices`.
export const gatewayWebSocketSpace = defineSpace<
  InboundWebSocketRequest,
  InboundWebSocketResponse,
  GatewayWebSocketServices
>();

export const INBOUND_HTTP_REQUEST = {
  'inbound.http.url': required,
  'inbound.http.method': required,
  'inbound.http.headers': required,
  'inbound.http.raw': required,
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

export const GATEWAY_CORE_REQUEST = {
  'inbound.http.headers': required,
  modelId: required,
  payload: required,
} as const;

export const GATEWAY_CORE_RESPONSE = {
  response: required,
} as const;

export const GATEWAY_TARGET_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const translatedResponseEdge = <
  SourceOp extends ProtocolOp,
  TargetOp extends ProtocolOp,
>() => ({
  needs: { response: required<ProtocolOperationResult<TargetOp>>() },
  provides: {
    response: required<ProtocolOperationResult<SourceOp>>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
  },
});

type TargetExtras<Op extends ProtocolOp> = {
  readonly [K in Exclude<keyof ProtocolOpMap[Op]['request'], 'payload'>]: RequiredSlot<ProtocolOpMap[Op]['request'][K]>;
};

export const translationEdge = <Source extends ProtocolOp, Target extends ProtocolOp>(
  extras: TargetExtras<Target>,
) => ({
  request: {
    provides: {
      payload: required<ProtocolOpMap[Target]['request']['payload']>(),
      ...extras,
    },
  },
  response: translatedResponseEdge<Source, Target>(),
});
