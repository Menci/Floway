export { isAbortError } from './abort.ts';

export {
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  serializeModelPathOpenAIAudioTranscriptionRequest,
} from './body/audio.ts';
export type { OpenAIAudioTranscriptionFormEntry, OpenAIAudioTranscriptionRequest } from './body/audio.ts';

export {
  parseBufferedHttpBody,
  parseHttpRequestBody,
  serializeBufferedHttpResponseBody,
  serializeHttpRequestBody,
  toOwnedBytes,
} from './body/http.ts';
export type { SerializedRequestWire } from './body/http.ts';

export {
  base64ToBytes,
  bytesToBase64,
  isBase64ImageDataUrl,
  parseBase64ImageDataUrl,
} from './body/image-data-url.ts';

export {
  serializeOpenAIImagesEditsJsonPayload,
  serializeOpenAIImagesEditsRequest,
} from './body/images.ts';
export type { OpenAIImagesEditsRequest, OpenAIImagesEditsSource } from './body/images.ts';

export { encodeJsonBody, sha256Json, sha256JsonHex } from './body/json.ts';
export type { UploadedFile } from './body/multipart.ts';

export {
  hasFlag,
  OPTIONAL_FLAG_IDS,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './catalog/flags.ts';
export type { FlagDefaults, FlagId, FlagOverrides } from './catalog/flags.ts';

export { joinBaseAndPath, validateUpstreamPath } from './catalog/join.ts';
export type { ValidatePathErr, ValidatePathOk } from './catalog/join.ts';

export {
  chatField,
  endpointsField,
  isRecord,
  modelsField,
  nonEmptyStringField,
  opaqueBlobCompatibilityScopeField,
  optionalStringField,
  pricingField,
  publicModelId,
} from './catalog/model-config.ts';
export type { UpstreamChatModelConfig, UpstreamModelConfig } from './catalog/model-config.ts';

export { MODEL_PREFIX_MAX_LENGTH, MODEL_PREFIX_REGEX, normalizeModelPrefix } from './catalog/model-prefix.ts';
export type { AddressableForm, ModelPrefixConfig } from './catalog/model-prefix.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind, normalizeUpstreamHue, UPSTREAM_HUE_DEGREES } from './catalog/model.ts';
export type {
  InternalAliasedFrom,
  InternalModel,
  ProxyFallbackEntry,
  UpstreamKind,
  UpstreamModel,
  UpstreamModelSource,
  UpstreamRecord,
} from './catalog/model.ts';

export { fetchUpstreamModels, UpstreamModelsUnavailableError } from './catalog/models-fetch.ts';
export type { UpstreamModelsFailureResponse } from './catalog/models-fetch.ts';

export { internalDebugErrorFields, toInternalDebugError } from './error.ts';
export type { InternalDebugError } from './error.ts';

export { directFetcher, toRequestInit } from './fetch.ts';
export type { Fetcher, FetchInit, HttpHeaderLines, UpstreamFetchOptions } from './fetch.ts';

export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './metrics/identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels, UpstreamMetricLabelValue } from './metrics/identity.ts';

export {
  formatUpstreamMetricIdentity,
  groupUpstreamMetricSamples,
  quotaPercentDisplay,
  recordUpstreamMetric,
  recordUpstreamMetrics,
  resolveUpstreamMetricDisplaySeries,
  upstreamMetricAxisPriority,
} from './metrics/series.ts';
export type {
  GroupedUpstreamMetricSamples,
  UpstreamMetricDisplay,
  UpstreamMetricDisplayOptions,
  UpstreamMetricDisplaySeries,
  UpstreamMetricLabelKey,
  UpstreamMetricObservation,
  UpstreamMetrics,
  UpstreamMetricSample,
  UpstreamMetricUnit,
} from './metrics/series.ts';

export { parsePerformanceOperation } from './metrics/telemetry.ts';
export type { PerformanceOperation, PerformanceTelemetryContext, TelemetryModelIdentity } from './metrics/telemetry.ts';

export {
  createOAuthFlightRegistry,
  DEFAULT_OAUTH_REFRESH_TIMEOUT_MS,
  isOAuthTokenRateLimitError,
  OAuthRefreshTimeoutError,
  oauthRateLimitProtocolError,
  OAuthTokenRateLimitError,
  resolveOAuthAccessToken,
} from './oauth-flight.ts';
export type {
  CreateOAuthFlightRegistryOptions,
  OAuthAccountState,
  OAuthDetach,
  OAuthFlightRegistry,
  OAuthTokenResolution,
  ResolveOAuthAccessTokenOptions,
  RunSingleFlightOptions,
} from './oauth-flight.ts';

export { composeUpstreamPipeline } from './pipeline/compose.ts';
export type {
  ComposeUpstreamPipelineOptions,
  PreparedUpstreamHttpRequest,
  PrepareUpstreamRequestResult,
  UpstreamPrepareFn,
  UpstreamPrepareScope,
} from './pipeline/compose.ts';

export {
  abortedTransportError,
  jsonProtocolError,
  sseHttpBody,
  textProtocolError,
  upstreamHttpProtocolError,
} from './pipeline/http.ts';
export type {
  DownstreamHttpResponseBody,
  HttpMultipartPart,
  HttpRequestBody,
  HttpResponseHead,
  HttpTransportError,
  ProtocolError,
  RawHttpResponse,
  RawHttpResponseResult,
  UpstreamHttpResponseBody,
} from './pipeline/http.ts';

export { NON_BILLABLE_UPSTREAM_OPS, UPSTREAM_OP_SLUG } from './pipeline/ops.ts';
export type {
  AnthropicMessagesUpstreamPayload,
  NonBillableUpstreamOp,
  OpenAIAudioTranscriptionStreamItem,
  UpstreamOp,
  UpstreamOpMap,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamResult,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from './pipeline/ops.ts';

export {
  toUpstreamSnapshot,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpaces,
} from './pipeline/space.ts';
export type {
  FetcherOptions,
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamOpSpace,
  UpstreamOpSpaceMap,
  UpstreamPipeline,
  UpstreamPipelineMap,
  UpstreamPipelineRequest,
  UpstreamPipelineResponse,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from './pipeline/space.ts';

export {
  createDecodeProtocolResponseStage,
  decodeProtocolResponseStages,
} from './pipeline/stages/decode-protocol-response.ts';
export type {
  DecodeProtocolResponseHandlers,
  DecodeProtocolResponseStageMap,
  DecodeProtocolScalarContext,
  DecodeProtocolScalarFn,
  DecodeProtocolStreamContext,
  DecodeProtocolStreamFn,
  UpstreamScalarHttpBody,
} from './pipeline/stages/decode-protocol-response.ts';

export { createFilterHeadersStage } from './pipeline/stages/filter-headers.ts';
export type { InboundHeaderMatcher } from './pipeline/stages/filter-headers.ts';

export { createPrepareRequestStage } from './pipeline/stages/prepare-request.ts';

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export { headersToWireLines, sendHttpStage } from './pipeline/stages/send-http.ts';

export type { UpstreamGetModelsOptions, UpstreamPlugin } from './plugin.ts';

export { UpstreamGoneError } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamsRepoSlim } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';
