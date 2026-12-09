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
  readResponseBytes,
  serializeHttpRequestBody,
} from './http/body.ts';
export type { SerializedHttpRequestBody } from './http/body.ts';

export type { EncodedMultipartBody } from './http/multipart.ts';

export { sendHttp } from './http/send.ts';
export type { SendHttpRequest, SendHttpResult } from './http/send.ts';

export {
  abortedHttpTransportFailure,
  outboundHttpRawResponse,
  sseHttpBody,
  UpstreamContractError,
} from './http/types.ts';
export type {
  HttpCapture,
  HttpCaptureRecorder,
  HttpCaptureRequest,
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OutboundHttpRawResponse,
  OutboundHttpRawResponseBody,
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
  abortedOperationError,
  operationErrorFromTransportFailure,
} from './pipeline/error.ts';
export type {
  OperationError,
  OperationErrorResponse,
} from './pipeline/error.ts';

export { createSendHttpStage } from './pipeline/stages/send-http.ts';
export type { SendHttpStageOptions } from './pipeline/stages/send-http.ts';

export { createReadHttpResponseStage } from './pipeline/stages/read-http-response.ts';
export type { ReadHttpResponseStageOptions } from './pipeline/stages/read-http-response.ts';

export { createDecodeProtocolResponseStage } from './pipeline/stages/decode-protocol-response.ts';
export type {
  DecodeProtocolResponseStageOptions,
  DecodeProtocolScalarContext,
  DecodeProtocolScalarFn,
  DecodeProtocolStreamContext,
  DecodeProtocolStreamFn,
} from './pipeline/stages/decode-protocol-response.ts';

export { UPSTREAM_OP_SLUG } from './pipeline/ops.ts';
export type {
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpRequestFields,
  UpstreamProtocolError,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamResult,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from './pipeline/ops.ts';

export {
  toUpstreamSnapshot,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpace,
  upstreamOpSpaces,
} from './pipeline/space.ts';
export type {
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamHttpService,
  UpstreamOpBaseRequest,
  UpstreamOpSpace,
  UpstreamPipeline,
  UpstreamPipelineMap,
  UpstreamPipelineRequest,
  UpstreamPipelineResponse,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from './pipeline/space.ts';

export type { UpstreamGetModelsOptions, UpstreamPlugin } from './plugin.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind } from './record.ts';
export type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord } from './record.ts';

export { UpstreamGoneError } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from './url.ts';
