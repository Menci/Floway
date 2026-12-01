export { headersForAnthropicMessagesCall } from './anthropic-messages.ts';
export {
  serializeModelFieldOpenAIAudioTranscriptionBody,
  serializeModelPathOpenAIAudioTranscriptionBody,
} from './audio.ts';

export type { InternalDebugError } from './error.ts';
export { internalDebugErrorFields, toInternalDebugError } from './error.ts';

export type { FlagDefaults, FlagId, FlagOverrides } from './flags.ts';
export {
  OPTIONAL_FLAG_IDS,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './flags.ts';

export {
  base64ToBytes,
  bytesToBase64,
  isBase64ImageDataUrl,
  parseBase64ImageDataUrl,
} from './image-helpers.ts';
export {
  serializeOpenAIImagesEditsBody,
  serializeOpenAIImagesEditsJsonPayload,
} from './images.ts';

export type { ValidatePathErr, ValidatePathOk } from './join.ts';
export { joinBaseAndPath, validateUpstreamPath } from './join.ts';

export { sha256Json, sha256JsonHex } from './json-hash.ts';
export { encodeJsonBody, jsonByteChunks } from './json-request.ts';

export type {
  UpstreamChatModelConfig,
  UpstreamModelConfig,
} from './model-config.ts';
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
} from './model-config.ts';

export type { AddressableForm, ModelPrefixConfig } from './model-prefix.ts';
export { MODEL_PREFIX_MAX_LENGTH, MODEL_PREFIX_REGEX, normalizeModelPrefix } from './model-prefix.ts';

export type {
  InternalAliasedFrom,
  InternalModel,
  ProxyFallbackEntry,
  UpstreamKind,
  UpstreamModel,
  UpstreamModelSource,
  UpstreamRecord,
  UpstreamSnapshot,
} from './model.ts';
export {
  ALL_UPSTREAM_KINDS,
  assertUpstreamKind,
  normalizeUpstreamHue,
  toUpstreamSnapshot,
  UPSTREAM_HUE_DEGREES,
} from './model.ts';

export {
  fetchUpstreamModels,
  UpstreamModelsUnavailableError,
} from './models-fetch.ts';
export type { UpstreamModelsFailureResponse } from './models-fetch.ts';

export type { EncodedHttpBody, MultipartFormField } from './multipart.ts';
export { encodeMultipartFormData } from './multipart.ts';

export type { Fetcher, FetchInit, HttpHeaderLines } from './options.ts';
export { directFetcher, toRequestInit } from './options.ts';

export {
  decodeJsonBody,
  decodeJsonObjectBody,
  decodeRawBytesBody,
  DEFAULT_MAX_UPSTREAM_BODY_BYTES,
  DEFAULT_MAX_UPSTREAM_ERROR_BODY_BYTES,
  defaultParseResponseConfig,
  parseResponse,
  parseStreamResponse,
  parseUpstreamErrorResponse,
  readUpstreamBody,
  stripHttpResponseBody,
  transportFailureError,
} from './parse-response.ts';
export type {
  ParsedUpstreamError,
  ParsedUpstreamResponse,
  ParseResponseConfig,
  UpstreamBodyReadError,
  UpstreamScalarDecoder,
  UpstreamStreamDecoder,
} from './parse-response.ts';

export type { UpstreamRuntimeRepo, UpstreamsRepoSlim } from './repo.ts';
export { getUpstreamRuntimeRepo, initUpstreamRuntimeRepo, UpstreamGoneError } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  createParseResponseStage,
  createUpstreamDialStage,
  httpTerminal,
} from './stages.ts';
export type {
  ComposeUpstreamPipelineOptions,
  PreparedUpstreamRequest,
  PrepareUpstreamRequest,
  UpstreamDialStageOptions,
} from './stages.ts';

export type { PerformanceOperation, PerformanceTelemetryContext, TelemetryModelIdentity } from './telemetry.ts';
export { parsePerformanceOperation, PERFORMANCE_OPERATIONS } from './telemetry.ts';

export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './upstream-metric-identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels, UpstreamMetricLabelValue } from './upstream-metric-identity.ts';

export {
  formatUpstreamMetricIdentity,
  groupUpstreamMetricSamples,
  quotaPercentDisplay,
  recordUpstreamMetric,
  recordUpstreamMetrics,
  resolveUpstreamMetricDisplaySeries,
  upstreamMetricAxisPriority,
} from './upstream-metrics.ts';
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
} from './upstream-metrics.ts';

export {
  upstreamBaseFacts,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
} from './upstream.ts';
export type {
  AnthropicMessagesRequestPayload,
  InboundHeaderMatcher,
  ProtocolError,
  UpstreamBaseRequestFacts,
  UpstreamBaseResponseFacts,
  UpstreamFetcherOptions,
  UpstreamGetModelsOptions,
  UpstreamOperation,
  UpstreamOperationMap,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPipeline,
  UpstreamPipelines,
  UpstreamPlugin,
  UpstreamRequestEntry,
  UpstreamRequestFacts,
  UpstreamResponseExit,
  UpstreamResponseFacts,
  UpstreamResult,
  UpstreamServices,
  UpstreamStreamItem,
} from './upstream.ts';
