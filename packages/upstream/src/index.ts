export type {
  OpenAIChatCompletionsInvocation,
  GeminiGenerateContentInvocation,
  ChatTargetApi,
  AnthropicMessagesInvocation,
  ModelCandidate,
  OpenAIResponsesInvocation,
} from './invocation.ts';

export type { InternalDebugError } from './error.ts';
export { internalDebugErrorFields, toInternalDebugError } from './error.ts';

export type {
  ApiErrorResult,
  BufferedHttpResult,
  EventResult,
  EventResultMetadata,
  ExecuteResult,
  HttpHead,
  InternalErrorResult,
  PlainResult,
} from './result.ts';
export {
  bufferedResultToResponse,
  decodeResponseBody,
  discardUpstreamResponse,
  eventResult,
  internalErrorResult,
  plainResult,
  readResponseBody,
  readUpstreamApiError,
} from './result.ts';

export type {
  InternalAliasedFrom,
  InternalModel,
  UpstreamModel,
  ProxyFallbackEntry,
  UpstreamModelSource,
  UpstreamKind,
  UpstreamRecord,
} from './model.ts';
export { ALL_UPSTREAM_KINDS, assertUpstreamKind, normalizeUpstreamHue, UPSTREAM_HUE_DEGREES } from './model.ts';
export type { PerformanceOperation, PerformanceTelemetryContext, TelemetryModelIdentity } from './telemetry.ts';
export { parsePerformanceOperation, PERFORMANCE_OPERATIONS } from './telemetry.ts';

export type { AddressableForm, ModelPrefixConfig } from './model-prefix.ts';
export { MODEL_PREFIX_MAX_LENGTH, MODEL_PREFIX_REGEX, normalizeModelPrefix } from './model-prefix.ts';

export type {
  Upstream,
  InboundHeaderMatcher,
  UpstreamInstance,
  UpstreamCallResult,
  UpstreamCompactionResult,
  UpstreamRerankCallResult,
  UpstreamDecisionCallResult,
  UpstreamModule,
  AnthropicMessagesUpstreamCallOptions,
  UpstreamOpenAIResponsesResult,
  UpstreamStreamResult,
  OpenAIResponsesAction,
  UpstreamCallOptions,
} from './upstream.ts';
export { headersForAnthropicMessagesCall } from './anthropic-messages.ts';
export type { OpenAIImagesEditsRequest, OpenAIImagesEditsSource } from './images.ts';
export { serializeOpenAIImagesEditsJsonPayload, serializeOpenAIImagesEditsRequest } from './images.ts';
export type { OpenAIAudioTranscriptionFormEntry, OpenAIAudioTranscriptionRequest } from './audio.ts';
export { serializeModelFieldOpenAIAudioTranscriptionRequest, serializeModelPathOpenAIAudioTranscriptionRequest } from './audio.ts';
export type { UpstreamStreamParser } from './streaming.ts';
export { streamingUpstreamCall } from './streaming.ts';

export { formatUpstreamMetricIdentity, groupUpstreamMetricSamples, quotaPercentDisplay, recordUpstreamMetric, recordUpstreamMetrics, resolveUpstreamMetricDisplaySeries, upstreamMetricAxisPriority } from './upstream-metrics.ts';
export type { GroupedUpstreamMetricSamples, UpstreamMetrics, UpstreamMetricDisplay, UpstreamMetricDisplayOptions, UpstreamMetricDisplaySeries, UpstreamMetricLabelKey, UpstreamMetricObservation, UpstreamMetricSample, UpstreamMetricUnit } from './upstream-metrics.ts';
export { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey } from './upstream-metric-identity.ts';
export type { UpstreamMetricIdentity, UpstreamMetricLabels, UpstreamMetricLabelValue } from './upstream-metric-identity.ts';
export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export type { UpstreamRuntimeRepo, UpstreamsRepoSlim } from './repo.ts';
export { getUpstreamRuntimeRepo, initUpstreamRuntimeRepo, UpstreamGoneError } from './repo.ts';

export {
  UpstreamModelsUnavailableError,
  fetchUpstreamModels,
} from './models-fetch.ts';
export type { UpstreamModelsFailureResponse } from './models-fetch.ts';

export type { FlagDefault, FlagDefaults, FlagId, FlagOverrides } from './flags.ts';
export {
  OPTIONAL_FLAG_IDS,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
  unavailableFlagIds,
  withoutUnavailableFlags,
} from './flags.ts';

export type {
  UpstreamModelConfig,
  UpstreamChatModelConfig,
} from './model-config.ts';
export {
  chatField,
  endpointsField,
  isRecord,
  modelsField,
  nonEmptyStringField,
  optionalStringField,
  opaqueBlobCompatibilityScopeField,
  pricingField,
  publicModelId,
} from './model-config.ts';

export type { ValidatePathErr, ValidatePathOk } from './join.ts';
export { joinBaseAndPath, validateUpstreamPath } from './join.ts';

export type { Fetcher, FetchInit, HttpHeaderLines, ReplayableBody, UpstreamFetchOptions } from './options.ts';
export { directFetcher, dispatchUpstreamFetch, identityWrapUpstreamCall, isReplayableBody, toRequestInit } from './options.ts';

export { isAbortError } from './abort.ts';

export { jsonRequestBody } from './json-request.ts';
export { sha256Json, sha256JsonHex } from './json-hash.ts';

export {
  CLIENT_PROFILES,
  CLIENT_PROFILE_DEFAULT_FLAGS,
  CLIENT_PROFILE_INBOUND_HEADER_ALLOWLIST,
  isClientProfile,
  type ClientProfile,
  buildClaudeCodeReshapedHeaders,
  CLAUDE_CLI_VERSION,
  CLAUDE_CODE_BILLING_BETA,
  CLAUDE_CODE_HEADERS_HAIKU,
  CLAUDE_CODE_HEADERS_SONNET_OPUS,
  CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
  claudeCodeAnthropicMessagesBoundary,
  headersForClaudeCodeCountTokensCall,
  isClaudeCodeShapedRequest,
  parseMetadataUserID,
  pickClaudeCodeHeaders,
  runWithClaudeCodeAnthropicMessagesProfile,
  IDENTITY_BLOCK,
  DEFAULT_TEMPLATE_BLOCK,
  buildBillingBlock,
  computeCcVersionFingerprint,
  type AnthropicMessagesBoundaryCtx,
  type ClaudeCodeAnthropicMessagesProfileOptions,
  type ClaudeCodeAnthropicMessagesShapedCall,
  type ClaudeCodeCountTokensHeadersOptions,
  type ClaudeCodeReshapedHeadersOptions,
  type ClaudeCodeShapedRequestInput,
  type ParsedUserId,
} from './client-profiles/index.ts';

export {
  base64ToBytes,
  bytesToBase64,
  isBase64ImageDataUrl,
  parseBase64ImageDataUrl,
} from './image-helpers.ts';
