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

// Inbound client headers and outbound remote HTTP traffic are distinct
// directional namespaces (`inbound.http.*` vs `outbound.http.*`) sharing
// identical value primitives. Upstreams that inspect inbound client headers
// declare `'inbound.http.headers': required` alongside `UPSTREAM_REQUEST`;
// other upstreams declare `UPSTREAM_REQUEST` directly.
export interface UpstreamBaseRequest {
  'inbound.http.headers': HttpHeaders;
  'outbound.http.url': string;
  'outbound.http.method': string;
  'outbound.http.headers': HttpHeaders;
  'outbound.http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

// Upstreams report the effective `model?: UpstreamModel` resolved during
// execution; the gateway derives billing, telemetry, and usage attribution
// from that `UpstreamModel` on its own side.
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
  payload: UpstreamOpMap[Op]['request']['payload'];
}

export type UpstreamRequest<Op extends UpstreamOp> =
  UpstreamOpBaseRequest<Op>
  & UpstreamOpMap[Op]['request'];

export interface UpstreamResponse<Op extends UpstreamOp> extends UpstreamBaseResponse {
  response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
}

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
  model: optional,
} as const;

export type UpstreamPipelineRequest<Op extends UpstreamOp> =
  Pick<UpstreamBaseRequest, 'upstream' | 'model' | 'inbound.http.headers'> & UpstreamOpMap[Op]['request'];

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

export type UpstreamOpSpaceMap = {
  readonly [Op in UpstreamOp]: Space<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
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

const asDomainBaseSpace = <BaseReq, BaseRes>() =>
  <Req extends BaseReq, Res extends BaseRes>(
    space: Space<Req, Res, UpstreamServices>,
  ): Space<BaseReq, BaseRes, UpstreamServices> =>
    space as unknown as Space<BaseReq, BaseRes, UpstreamServices>;

// Returns the existing `upstreamOpSpaces[op]` singleton typed with the uniform
// `UpstreamOpBaseRequest<Op>` key set so op-generic stages bind directly to the
// centralized domain Space while `Op` remains uninstantiated.
export const upstreamOpSpace = <Op extends UpstreamOp>(
  op: Op,
): Space<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  asDomainBaseSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>>()(upstreamOpSpaces[op]);
