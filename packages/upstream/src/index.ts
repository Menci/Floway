export {
  hasFlag,
  OPTIONAL_FLAG_IDS,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './flags.ts';
export type { FlagDefaults, FlagId, FlagOverrides } from './flags.ts';

export {
  formatBufferedBodySnippet,
  parseBufferedHttpBody,
  parseJsonObjectFromBufferedBody,
  serializeHttpRequestBody,
} from './http/body.ts';
export type { SerializedHttpRequestBody } from './http/body.ts';

export type { EncodedMultipartBody } from './http/multipart.ts';

export { sendHttp } from './http/send.ts';
export type { SendHttpOptions, SendHttpRequest, SendHttpResult } from './http/send.ts';

export {
  abortedHttpTransportFailure,
  UpstreamContractError,
} from './http/types.ts';
export type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseHead,
  HttpTransportFailure,
  OutboundHttpRequest,
} from './http/types.ts';

export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './metrics/identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels } from './metrics/identity.ts';

export { recordUpstreamMetrics } from './metrics/record.ts';
export type { UpstreamMetrics } from './metrics/record.ts';

export {
  chatField,
  endpointsField,
  isRecord,
  modelsField,
  nonEmptyStringField,
  opaqueBlobCompatibilityScopeField,
  pricingField,
  publicModelId,
} from './model-config.ts';
export type { UpstreamChatModelConfig, UpstreamModelConfig } from './model-config.ts';

export type { ModelMetadata, UpstreamModel } from './model.ts';

export { fetchUpstreamModels, UpstreamModelsUnavailableError } from './models-fetch.ts';
export type { UpstreamModelsFailureResponse } from './models-fetch.ts';

export {
  createOAuthFlightRegistry,
  isOAuthTokenRateLimitError,
  OAuthRefreshTimeoutError,
  OAuthTokenRateLimitError,
  resolveOAuthAccessToken,
} from './oauth.ts';
export type {
  OAuthAccountState,
  OAuthDetach,
  OAuthTokenResolution,
} from './oauth.ts';

export {
  abortedErrorResponse,
  abortedOperationError,
  operationErrorFromTransportFailure,
  operationOk,
  protocolErrorResponse,
  rawErrorResponse,
  transportErrorResponse,
} from './pipeline/error.ts';
export type {
  OperationError,
  OperationErrorResponse,
  OperationOk,
} from './pipeline/error.ts';

export { sseHttpBody } from './pipeline/http.ts';
export type {
  AbortedFailure,
  HttpResponseBody,
  OutboundHttpFramedResponse,
  OutboundHttpRawResponse,
} from './pipeline/http.ts';

export { attachAnthropicBetaHeaderStage } from './pipeline/stages/attach-anthropic-beta-header.ts';

export { createFilterInboundHeadersStage } from './pipeline/stages/filter-inbound-headers.ts';
export type { FilterInboundHeadersStageOptions } from './pipeline/stages/filter-inbound-headers.ts';

export { createBuildHttpRequestStage } from './pipeline/stages/build-http-request.ts';
export type {
  BuildHttpRequestInput,
  BuildHttpRequestStageOptions,
} from './pipeline/stages/build-http-request.ts';

export { sendHttpStage } from './pipeline/stages/send-http.ts';

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export { createDecodeProtocolResponseStage } from './pipeline/stages/decode-protocol-response.ts';
export type { DecodeProtocolResponseStageOptions } from './pipeline/stages/decode-protocol-response.ts';

export { PROTOCOL_OPS } from './pipeline/ops.ts';
export type {
  DecodeProtocolScalarContext,
  DecodeProtocolScalarFn,
  DecodeProtocolStepRequest,
  DecodeProtocolStreamContext,
  DecodeProtocolStreamFn,
  OperationStreamError,
  ProtocolError,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolOpSpec,
  ProtocolResponse,
  ProtocolScalarResponse,
  ProtocolStreamEvent,
  ProtocolStreamOp,
} from './pipeline/ops.ts';

export {
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_DECISION_REQUEST,
  UPSTREAM_REQUEST,
  UPSTREAM_RERANK_REQUEST,
  upstreamSpace,
} from './pipeline/space.ts';
export type {
  OperationResponse,
  ProtocolOperationResult,
  UpstreamHttpService,
  UpstreamPipeline,
  UpstreamPipelineMap,
  UpstreamPipelineRequest,
  UpstreamServices,
} from './pipeline/space.ts';

export { upstreamRegistry } from './registry.ts';
export type {
  UpstreamGetModelsOptions,
  UpstreamRegistration,
  UpstreamRegistry,
} from './registry.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind, toUpstreamSnapshot } from './record.ts';
export type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord, UpstreamSnapshot } from './record.ts';

export { UpstreamGoneError } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from './url.ts';
