export {
  normalizeOptionOverrides,
  parseOptionOverridesWire,
  resolveEffectiveOptions,
} from '@floway-dev/upstream-shared';
export type {
  UpstreamOptionDefaults,
  UpstreamOptionOverrides,
  UpstreamOptionValues,
} from '@floway-dev/upstream-shared';

export {
  toWebSocketUrl,
  WebSocketHandshakeRejectedError,
  WebSocketStaleConnectionError,
} from './outbound-websocket.ts';
export type {
  OutboundWebSocketAcquireInput,
  OutboundWebSocketConnectionLocalRecord,
  OutboundWebSocketHandle,
  UpstreamWebSocketService,
} from './outbound-websocket.ts';

export {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
  parseBufferedHttpBody,
} from './http/body.ts';

export { UpstreamContractError } from './http/types.ts';
export type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseHead,
  HttpTransportFailure,
  OutboundHttpRequest,
} from './http/types.ts';

export { normalizeUpstreamMetricIdentity } from '@floway-dev/upstream-shared';
export type { UpstreamMetricLabels } from '@floway-dev/upstream-shared';

export { recordUpstreamMetrics } from './metrics/record.ts';

export {
  chatField,
  endpointsField,
  isRecord,
  modelsField,
  nonEmptyStringField,
  opaqueBlobCompatibilityScopeField,
  pricingField,
  publicModelId,
} from '@floway-dev/upstream-shared';
export type { ChatModelInfo, UpstreamModelConfig } from '@floway-dev/upstream-shared';

export { requireDecisionTarget, requireRerankTarget } from '@floway-dev/upstream-shared';
export type { ModelMetadata, UpstreamModel } from '@floway-dev/upstream-shared';

export { fetchUpstreamModels, UpstreamModelsUnavailableError } from './models-fetch.ts';
export type { UpstreamModelsFailureResponse } from './models-fetch.ts';

export {
  createOAuthFlightRegistry,
  isOAuthTokenRateLimitError,
  OAuthTokenRateLimitError,
  resolveOAuthAccessToken,
} from './oauth.ts';
export type {
  OAuthAccountState,
  OAuthDetach,
  OAuthTokenResolution,
} from './oauth.ts';

export {
  appendOpaqueTrailer,
  concatBytes,
  decodeOpaqueValue,
  encodeOpaqueValue,
  MAX_OPAQUE_TRAILER_BYTES,
  splitOpaqueTrailer,
  uint16be,
  type OpaqueValueOrigin,
} from './opaque-trailer.ts';

export {
  abortedError,
  isUnauthorizedOperationResponse,
  operationOk,
  protocolError,
  rawError,
  transportError,
} from './pipeline/error.ts';
export type {
  OperationError,
  OperationOk,
} from './pipeline/error.ts';

export type {
  AbortedFailure,
  HttpResponseBody,
  OutboundHttpFramedResponse,
  OutboundHttpRawResponse,
} from './pipeline/http.ts';

export type {
  OutboundWebSocketRequest,
  OutboundWebSocketResponse,
} from './pipeline/websocket.ts';

export { attachAnthropicBetaHeaderStage } from './pipeline/stages/attach-anthropic-beta-header.ts';

export { createFilterInboundHeadersStage } from './pipeline/stages/filter-inbound-headers.ts';

export { createBuildHttpRequestStage } from './pipeline/stages/build-http-request.ts';
export type { BuildHttpRequestInput } from './pipeline/stages/build-http-request.ts';

export { createBuildWebSocketRequestStage } from './pipeline/stages/build-websocket-request.ts';
export type { BuildWebSocketRequestInput } from './pipeline/stages/build-websocket-request.ts';

export { sendHttpStage } from './pipeline/stages/send-http.ts';

export { createSendWebSocketStage, sendWebSocketStage } from './pipeline/stages/send-websocket.ts';
export type {
  SendWebSocketInput,
  SendWebSocketStageOptions,
  WebSocketControlEventHandler,
} from './pipeline/stages/send-websocket.ts';

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export {
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  decodeOpenAIResponsesWebSocketStage,
} from './pipeline/stages/decode-protocol-response.ts';
export type { DecodeOpenAIResponsesCompactFn } from './pipeline/stages/decode-protocol-response.ts';

export { buildOpenAIResponsesWebSocketBody } from './pipeline/lib/openai-responses-session.ts';

export {
  createManageOpenAIResponsesSessionBranch,
  createManageOpenAIResponsesSessionStage,
} from './pipeline/stages/manage-openai-responses-session.ts';
export type {
  ManageOpenAIResponsesSessionBranchInput,
  ManageOpenAIResponsesSessionBranchOptions,
  ManageOpenAIResponsesSessionOptions,
} from './pipeline/stages/manage-openai-responses-session.ts';

export { PROTOCOL_OPS } from './pipeline/ops.ts';
export type {
  DecodeProtocolStreamFn,
  OpenAIResponsesAction,
  OperationStreamError,
  ProtocolError,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolResponse,
  ProtocolScalarResponse,
  ProtocolStreamEvent,
  ProtocolStreamOp,
} from './pipeline/ops.ts';

export {
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_WS_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
} from './pipeline/space.ts';
export type {
  OperationResponse,
  ProtocolOperationResult,
  UpstreamHttpService,
  UpstreamPipeline,
  UpstreamPipelineMap,
  UpstreamServices,
} from './pipeline/space.ts';

export type {
  UpstreamResponsesSessionMatch,
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from './responses-session.ts';

export { upstreamRegistry, upstreamRequiresNetworkForModels } from './registry.ts';
export type {
  UpstreamGetModelsOptions,
  UpstreamRegistration,
} from './registry.ts';

export {
  ALL_UPSTREAM_KINDS,
  assertUpstreamKind,
  createSnapshotConfigReader,
  DIRECT_FALLBACK_IDS,
  isDirectFallbackId,
  normalizeDisabledPublicModelIds,
  normalizeProxyFallbackList,
  normalizeUpstreamHue,
  parseDisabledPublicModelIdsWire,
  toUpstreamSnapshot,
  UPSTREAM_HUE_DEGREES,
  UpstreamGoneError,
} from '@floway-dev/upstream-shared';
export type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord, UpstreamSnapshot } from '@floway-dev/upstream-shared';

export { createUpstreamRuntimeRepo } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from '@floway-dev/upstream-shared';
