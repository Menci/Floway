export {
  describeOptionValueError,
  isKnownUpstreamOptionId,
  normalizeOptionOverrides,
  parseOptionOverridesWire,
  resolveEffectiveOptions,
  resolveUpstreamOptionsWithSource,
  UPSTREAM_OPTION_GROUPS,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  validateOptionOverridesRecord,
} from './options.ts';
export type {
  ResolvedUpstreamOptions,
  ResolvedUpstreamOptionValue,
  UpstreamOptionDefaults,
  UpstreamOptionGroupId,
  UpstreamOptionId,
  UpstreamOptionOverrides,
  UpstreamOptionScope,
  UpstreamOptionSpec,
  UpstreamOptionValues,
} from './options.ts';

export {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
  jsonReplayableBody,
  parseBufferedHttpBody,
  serializeHttpRequestBody,
} from './http/body.ts';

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

export { requireDecisionTarget, requireRerankTarget } from './model.ts';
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
  abortedError,
  isUnauthorizedOperationResponse,
  operationErrorFromTransportFailure,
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

export { readHttpResponseStage } from './pipeline/stages/read-http-response.ts';

export { createDecodeProtocolResponseStage } from './pipeline/stages/decode-protocol-response.ts';

export { createManageOpenAIResponsesSessionStage } from './pipeline/stages/manage-openai-responses-session.ts';

export { PROTOCOL_OPS } from './pipeline/ops.ts';
export type {
  DecodeProtocolScalarFn,
  DecodeProtocolStreamFn,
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
  UPSTREAM_REQUEST,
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

export type {
  UpstreamResponsesSessionMatch,
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from './responses-session.ts';

export { upstreamRegistry } from './registry.ts';
export type {
  UpstreamGetModelsOptions,
  UpstreamRegistration,
  UpstreamRegistry,
} from './registry.ts';

export {
  ALL_UPSTREAM_KINDS,
  assertUpstreamKind,
  createSnapshotConfigReader,
  toUpstreamSnapshot,
} from './record.ts';
export type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord, UpstreamSnapshot } from './record.ts';

export { UpstreamGoneError } from './repo.ts';
export type { UpstreamRuntimeRepo, UpstreamStateRepo } from './repo.ts';

export { runScheduledUsageRefresh } from './scheduled.ts';
export type { UpstreamScheduledOptions } from './scheduled.ts';

export { joinBaseAndPath, validateUpstreamPath } from './url.ts';
