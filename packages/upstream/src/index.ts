export {
  hasFlag,
  OPTIONAL_FLAG_IDS,
  parseFlagOverridesWire,
  resolveEffectiveFlags,
} from './flags.ts';
export type { FlagDefaults, FlagId, FlagOverrides } from './flags.ts';

export { parseBufferedHttpBody } from './http/body.ts';

export {
  jsonProtocolError,
  sseHttpBody,
  textProtocolError,
} from './http/types.ts';
export type {
  HttpCapture,
  HttpCaptureRequest,
  HttpExchangeCapture,
  HttpResponseHead,
  HttpTransportError,
  ProtocolError,
  RawHttpResponse,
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

export { UPSTREAM_OP_SLUG } from './pipeline/ops.ts';
export type {
  OpenAIResponsesAction,
  UpstreamOp,
  UpstreamOpRequestFields,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamResult,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from './pipeline/ops.ts';

export {
  toUpstreamSnapshot,
  UPSTREAM_ANTHROPIC_MESSAGES_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_PIPELINE_REQUEST,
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

export {
  createDecodeProtocolResponseStage,
  decodeProtocolResponseStage,
} from './pipeline/stages/decode-protocol-response.ts';

export { createFilterHeadersStage } from './pipeline/stages/filter-headers.ts';

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export { sendHttpStage } from './pipeline/stages/send-http.ts';

export type { UpstreamGetModelsOptions, UpstreamPlugin } from './plugin.ts';

export { ALL_UPSTREAM_KINDS, assertUpstreamKind } from './record.ts';
export type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord } from './record.ts';

export { UpstreamGoneError } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from './url.ts';
