import type {
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpRequestFields,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
} from './ops.ts';
import type {
  HttpCapture,
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OutboundHttpRawResponse,
} from '../http/types.ts';
import type { UpstreamModel } from '../model.ts';
import type { ProxyFallbackEntry, UpstreamKind, UpstreamRecord } from '../record.ts';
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
import type { HttpRequestBody, SseReadableFrame } from '@floway-dev/protocols/common';

// Data-plane projection of an upstream record carrying only the fields read
// during request execution, dial selection, and version-fenced CAS/L1 caches.
export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly version: number;
  readonly config: unknown;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

export const toUpstreamSnapshot = (
  record: UpstreamRecord & { readonly version: number },
): UpstreamSnapshot => ({
  id: record.id,
  kind: record.kind,
  version: record.version,
  config: record.config,
  proxyFallbackList: record.proxyFallbackList,
});

export interface UpstreamHttpService {
  readonly fetcher: (upstream: UpstreamSnapshot) => Fetcher;
  readonly capture?: HttpCapture;
}

export interface UpstreamServices {
  readonly http: UpstreamHttpService;
  readonly repo: UpstreamRuntimeRepo;
  readonly imageProcessor?: ImageProcessor;
}

export interface UpstreamBaseRequest {
  'inbound.http.headers': HttpHeaders;
  'outbound.http.url': string;
  'outbound.http.method': string;
  'outbound.http.headers': HttpHeaders;
  'outbound.http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

export interface UpstreamBaseResponse {
  'outbound.http.raw': Result<OutboundHttpRawResponse, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.body': Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>;
  model: UpstreamModel;
}

export const upstreamBaseSpace = defineSpace<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
>();

export interface UpstreamOpBaseRequest<Op extends UpstreamOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
}

export type UpstreamRequest<Op extends UpstreamOp> =
  UpstreamOpBaseRequest<Op> & UpstreamOpRequestFields<Op>;

export interface UpstreamResponse<Op extends UpstreamOp> extends UpstreamBaseResponse {
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
}

export const UPSTREAM_CLOSED_REQUEST = {
  upstream: required,
  model: required,
  payload: required,
} as const;

export const UPSTREAM_OPEN_REQUEST = {
  ...UPSTREAM_CLOSED_REQUEST,
  'inbound.http.headers': required,
} as const;

export const UPSTREAM_ANTHROPIC_CLOSED_REQUEST = {
  ...UPSTREAM_CLOSED_REQUEST,
  anthropicBeta: required,
} as const;

export const UPSTREAM_ANTHROPIC_OPEN_REQUEST = {
  ...UPSTREAM_OPEN_REQUEST,
  anthropicBeta: required,
} as const;

export const UPSTREAM_PIPELINE_RESPONSE = {
  response: required,
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
  model: optional,
} as const;

export type UpstreamPipelineRequest<Op extends UpstreamOp> =
  PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_OPEN_REQUEST> & UpstreamOpRequestFields<Op>;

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

export type UpstreamOpSpace<Op extends UpstreamOp> = Space<
  UpstreamRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type UpstreamOpSpaceMap = {
  readonly [Op in UpstreamOp]: UpstreamOpSpace<Op>;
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

export const upstreamOpSpace = <Op extends UpstreamOp>(op: Op): UpstreamOpSpace<Op> =>
  upstreamOpSpaces[op];
