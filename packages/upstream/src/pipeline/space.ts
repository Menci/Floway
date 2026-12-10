import type { HttpResponseBody, OutboundHttpRawResponse } from './http.ts';
import type {
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpMap,
  UpstreamProtocolResponse,
} from './ops.ts';
import type {
  HttpCapture,
  HttpResponseHead,
  HttpTransportFailure,
} from '../http/types.ts';
import type { UpstreamModel } from '../model.ts';
import type { UpstreamSnapshot } from '../record.ts';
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

// Direct HTTP service composition: `fetcher(upstream)` provides pure
// proxy-routed transport (also usable directly by OAuth and probe helpers),
// while `capture` is invoked explicitly at the `send-http` boundary.
export interface UpstreamHttpService {
  readonly fetcher: (upstream: UpstreamSnapshot) => Fetcher;
  readonly capture?: HttpCapture;
}

export interface UpstreamServices {
  readonly http: UpstreamHttpService;
  readonly repo: UpstreamRuntimeRepo;
  readonly imageProcessor?: ImageProcessor;
}

interface InboundHttpHeadersRequest {
  'inbound.http.headers': HttpHeaders;
}

interface UpstreamBaseRequest {
  'outbound.http.url': string;
  'outbound.http.method': string;
  'outbound.http.headers': HttpHeaders;
  'outbound.http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

interface UpstreamBaseResponse {
  'outbound.http.raw': Result<OutboundHttpRawResponse, HttpTransportFailure>;
  'outbound.http.dialStartedAt': number;
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  'outbound.http.body': Result<HttpResponseBody<SseReadableFrame>, HttpTransportFailure>;
}

interface ProtocolOpResponse<Op extends UpstreamOp> {
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
}

// Inbound client headers vocabulary composed by upstreams that inspect client
// headers (`custom`, `chatgpt`, `claude-code`) and by gateway pipelines.
// Upstreams that ignore client headers omit this space so reading
// `inbound.http.headers` is rejected at compile time.
export const inboundHttpHeadersSpace: Space<InboundHttpHeadersRequest, Record<never, never>> =
  defineSpace<InboundHttpHeadersRequest>();

// Outbound upstream execution vocabulary carrying target snapshot/model,
// outbound HTTP request/response transport keys, and `UpstreamServices`.
export const upstreamBaseSpace: Space<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =
  defineSpace<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices>();

type ProtocolOpSpaceMap = {
  readonly [Op in UpstreamOp]: Space<UpstreamOpMap[Op]['request'], ProtocolOpResponse<Op>>;
};

// Pure service-free protocol op vocabularies (`payload`, optional
// `anthropicBeta`, and `response`), shared by upstream and gateway pipelines.
export const protocolOpSpaces: ProtocolOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<UpstreamOpMap['openaiChatCompletions']['request'], ProtocolOpResponse<'openaiChatCompletions'>>(),
  openaiResponses: defineSpace<UpstreamOpMap['openaiResponses']['request'], ProtocolOpResponse<'openaiResponses'>>(),
  openaiResponsesCompact: defineSpace<UpstreamOpMap['openaiResponsesCompact']['request'], ProtocolOpResponse<'openaiResponsesCompact'>>(),
  anthropicMessages: defineSpace<UpstreamOpMap['anthropicMessages']['request'], ProtocolOpResponse<'anthropicMessages'>>(),
  anthropicMessagesCountTokens: defineSpace<UpstreamOpMap['anthropicMessagesCountTokens']['request'], ProtocolOpResponse<'anthropicMessagesCountTokens'>>(),
  geminiGenerateContent: defineSpace<UpstreamOpMap['geminiGenerateContent']['request'], ProtocolOpResponse<'geminiGenerateContent'>>(),
  geminiGenerateContentCountTokens: defineSpace<UpstreamOpMap['geminiGenerateContentCountTokens']['request'], ProtocolOpResponse<'geminiGenerateContentCountTokens'>>(),
  openaiCompletions: defineSpace<UpstreamOpMap['openaiCompletions']['request'], ProtocolOpResponse<'openaiCompletions'>>(),
  openaiEmbeddings: defineSpace<UpstreamOpMap['openaiEmbeddings']['request'], ProtocolOpResponse<'openaiEmbeddings'>>(),
  openaiImagesGenerations: defineSpace<UpstreamOpMap['openaiImagesGenerations']['request'], ProtocolOpResponse<'openaiImagesGenerations'>>(),
  openaiImagesEdits: defineSpace<UpstreamOpMap['openaiImagesEdits']['request'], ProtocolOpResponse<'openaiImagesEdits'>>(),
  openaiAudioTranscriptions: defineSpace<UpstreamOpMap['openaiAudioTranscriptions']['request'], ProtocolOpResponse<'openaiAudioTranscriptions'>>(),
  rerank: defineSpace<UpstreamOpMap['rerank']['request'], ProtocolOpResponse<'rerank'>>(),
  decision: defineSpace<UpstreamOpMap['decision']['request'], ProtocolOpResponse<'decision'>>(),
  alphaSearch: defineSpace<UpstreamOpMap['alphaSearch']['request'], ProtocolOpResponse<'alphaSearch'>>(),
});

export const UPSTREAM_REQUEST = {
  upstream: required,
  model: required,
  payload: required,
} as const;

export const UPSTREAM_ANTHROPIC_REQUEST = {
  ...UPSTREAM_REQUEST,
  anthropicBeta: required,
} as const;

export const UPSTREAM_PIPELINE_RESPONSE = {
  response: required,
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
} as const;

export type UpstreamPipelineRequest<Op extends UpstreamOp> =
  Pick<UpstreamBaseRequest, 'upstream' | 'model'>
  & InboundHttpHeadersRequest
  & UpstreamOpMap[Op]['request'];

export type UpstreamPipelineResponse<Op extends UpstreamOp> = PickSpec<
  UpstreamBaseResponse & ProtocolOpResponse<Op>,
  typeof UPSTREAM_PIPELINE_RESPONSE
>;

export type UpstreamPipeline<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<UpstreamPipelineRequest<Op>, UpstreamPipelineResponse<Op>, S>;

export type UpstreamPipelineMap = {
  readonly [Op in UpstreamOp]?: UpstreamPipeline<Op, UpstreamServices>;
};
