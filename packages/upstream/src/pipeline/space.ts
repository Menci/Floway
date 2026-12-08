import type {
  HttpResponseHead,
  HttpTransportError,
  ProtocolError,
  RawHttpResponseResult,
  UpstreamHttpResponseBody,
} from './http.ts';
import type {
  UpstreamOp,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
} from './ops.ts';
import type { FlagOverrides } from '../catalog/flags.ts';
import type { ModelPrefixConfig } from '../catalog/model-prefix.ts';
import type { ProxyFallbackEntry, UpstreamKind, UpstreamModel, UpstreamRecord } from '../catalog/model.ts';
import type { UpstreamRuntimeRepo } from '../repo.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  defineSpace,
  optional,
  required,
  type HttpHeaders,
  type PickSpec,
  type Pipeline,
  type Result,
  type Space,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

// Immutable operator configuration snapshot for a single upstream. Excludes
// volatile runtime state and live services so request fields remain pure data.
export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly usageRefreshIntervalMinutes: number;
  readonly sortOrder: number;
  readonly config: unknown;
  readonly flagOverrides: FlagOverrides;
  readonly disabledPublicModelIds: readonly string[];
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
  readonly modelPrefix: ModelPrefixConfig | null;
  readonly hue: number;
}

export const toUpstreamSnapshot = (record: UpstreamRecord): UpstreamSnapshot => ({
  id: record.id,
  kind: record.kind,
  name: record.name,
  enabled: record.enabled,
  usageRefreshIntervalMinutes: record.usageRefreshIntervalMinutes,
  sortOrder: record.sortOrder,
  config: record.config,
  flagOverrides: record.flagOverrides,
  disabledPublicModelIds: record.disabledPublicModelIds,
  proxyFallbackList: record.proxyFallbackList,
  modelPrefix: record.modelPrefix,
  hue: record.hue,
});

export interface FetcherOptions {
  // Set only by `sendHttpStage` for inference HTTP calls so gateway `HttpCapture`
  // and TTFT stamping exclude auxiliary token exchanges and detached probes.
  readonly capture?: boolean;
}

export interface UpstreamServices {
  readonly fetcher: (upstream: UpstreamSnapshot, options?: FetcherOptions) => Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly imageProcessor?: ImageProcessor;
}

export interface UpstreamBaseRequest {
  // Client passthrough headers entering from gateway; kept separate from
  // outbound `'http.headers'` so unfiltered client headers cannot reach the wire.
  'inbound.headers': HttpHeaders;
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

export interface UpstreamBaseResponse {
  'http.raw': RawHttpResponseResult;
  'http.head': HttpResponseHead | null;
  'http.body': UpstreamHttpResponseBody;
  'http.error': HttpTransportError;
  usageModelKey: string;
}

export const upstreamBaseSpace = defineSpace<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
>();

export interface UpstreamRequest<Op extends UpstreamOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
}

export interface UpstreamResponse<Op extends UpstreamOp> extends UpstreamBaseResponse {
  response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
}

export const UPSTREAM_PIPELINE_REQUEST = {
  'inbound.headers': required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const UPSTREAM_PIPELINE_RESPONSE = {
  'http.head': required,
  response: required,
  usageModelKey: optional,
} as const;

export type UpstreamPipelineRequest<Op extends UpstreamOp> = PickSpec<
  UpstreamRequest<Op>,
  typeof UPSTREAM_PIPELINE_REQUEST
>;

export type UpstreamPipelineResponse<Op extends UpstreamOp> = PickSpec<
  UpstreamResponse<Op>,
  typeof UPSTREAM_PIPELINE_RESPONSE
>;

export type UpstreamPipeline<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<UpstreamPipelineRequest<Op>, UpstreamPipelineResponse<Op>, S>;

export type UpstreamPipelineMap = {
  readonly [Op in UpstreamOp]?: UpstreamPipeline<Op, UpstreamServices>;
};

export type UpstreamOpSpace<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = Space<UpstreamRequest<Op>, UpstreamResponse<Op>, S>;

export type UpstreamOpSpaceMap = {
  readonly [Op in UpstreamOp]: UpstreamOpSpace<Op, UpstreamServices>;
};

export const upstreamOpSpaces: UpstreamOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<UpstreamRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<UpstreamRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<UpstreamRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
  anthropicMessages: defineSpace<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<UpstreamRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
  geminiGenerateContent: defineSpace<UpstreamRequest<'geminiGenerateContent'>, UpstreamResponse<'geminiGenerateContent'>, UpstreamServices>(),
  geminiGenerateContentCountTokens: defineSpace<UpstreamRequest<'geminiGenerateContentCountTokens'>, UpstreamResponse<'geminiGenerateContentCountTokens'>, UpstreamServices>(),
  openaiCompletions: defineSpace<UpstreamRequest<'openaiCompletions'>, UpstreamResponse<'openaiCompletions'>, UpstreamServices>(),
  openaiEmbeddings: defineSpace<UpstreamRequest<'openaiEmbeddings'>, UpstreamResponse<'openaiEmbeddings'>, UpstreamServices>(),
  openaiImagesGenerations: defineSpace<UpstreamRequest<'openaiImagesGenerations'>, UpstreamResponse<'openaiImagesGenerations'>, UpstreamServices>(),
  openaiImagesEdits: defineSpace<UpstreamRequest<'openaiImagesEdits'>, UpstreamResponse<'openaiImagesEdits'>, UpstreamServices>(),
  openaiAudioTranscriptions: defineSpace<UpstreamRequest<'openaiAudioTranscriptions'>, UpstreamResponse<'openaiAudioTranscriptions'>, UpstreamServices>(),
  rerank: defineSpace<UpstreamRequest<'rerank'>, UpstreamResponse<'rerank'>, UpstreamServices>(),
  decision: defineSpace<UpstreamRequest<'decision'>, UpstreamResponse<'decision'>, UpstreamServices>(),
  alphaSearch: defineSpace<UpstreamRequest<'alphaSearch'>, UpstreamResponse<'alphaSearch'>, UpstreamServices>(),
});
