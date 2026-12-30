export {
  normalizeOptionOverrides,
  parseOptionOverridesWire,
  resolveEffectiveOptions,
} from '@floway-dev/upstream-shared';
export type {
  PresetOrStringOptionValue,
  UpstreamOptionDefaults,
  UpstreamOptionOverrides,
  UpstreamOptionValues,
} from '@floway-dev/upstream-shared';

export { createAttemptRetentionController } from './attempt-retention.ts';
export type {
  AttemptRetentionControl,
  AttemptRetentionController,
  AttemptRetentionOptions,
} from './attempt-retention.ts';

export { createGracefulInterruptController } from './graceful-interrupt.ts';
export type {
  GracefulInterruptCallbacks,
  GracefulInterruptControl,
  GracefulInterruptController,
  GracefulInterruptHandler,
} from './graceful-interrupt.ts';

export { toWebSocketUrl } from './outbound-websocket.ts';
export type {
  OutboundWebSocketAcquireInput,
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
  endpointsField,
  generationField,
  isRecord,
  modelsField,
  nonEmptyStringField,
  opaqueBlobCompatibilityScopeField,
  pricingField,
  publicModelId,
} from '@floway-dev/upstream-shared';
export type { GenerationModelInfo, UpstreamModelConfig } from '@floway-dev/upstream-shared';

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

export { attachAnthropicBetaHeaderStage } from './pipeline/stages/attach-anthropic-beta-header.ts';

export { createFilterInboundHeadersStage } from './pipeline/stages/filter-inbound-headers.ts';

export { createBuildHttpRequestStage } from './pipeline/stages/build-http-request.ts';
export type { BuildHttpRequestInput } from './pipeline/stages/build-http-request.ts';

export { sendHttpStage } from './pipeline/stages/send-http.ts';

export { createSendOpenAIResponsesWebSocketStage } from './pipeline/stages/send-openai-responses-websocket.ts';
export type { WebSocketControlEventHandler } from './pipeline/stages/send-openai-responses-websocket.ts';

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export {
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
} from './pipeline/stages/decode-protocol-response.ts';
export type { DecodeOpenAIResponsesCompactFn } from './pipeline/stages/decode-protocol-response.ts';

export { createManageOpenAIResponsesSessionBranch } from './pipeline/stages/manage-openai-responses-session.ts';
export type {
  ManageOpenAIResponsesSessionBranchInput,
  ManageOpenAIResponsesSessionBranchOptions,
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

export {
  getUpstreamContributionRegistry,
  UpstreamPluginDependencyUnavailableError,
} from './contribution-registry.ts';
export type {
  RegisteredUpstreamContribution,
  UpstreamContributionOverlayEntry,
  UpstreamContributionRegistry,
} from './contribution-registry.ts';

export { upstreamRegistry, upstreamRequiresNetworkForModels } from './registry.ts';
export type {
  UpstreamGetModelsOptions,
  UpstreamRegistration,
  UpstreamRegistry,
} from './registry.ts';

export {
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
export type {
  ProxyFallbackEntry,
  UpstreamCatalogMode,
  UpstreamKind,
  UpstreamRecord,
  UpstreamSnapshot,
} from '@floway-dev/upstream-shared';

export { createUpstreamRuntimeRepo } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from '@floway-dev/upstream-shared';
