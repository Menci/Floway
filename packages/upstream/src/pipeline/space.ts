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

// Direct HTTP composition: `fetcher(upstream)` is pure proxy-routed transport
// (used directly by OAuth/probes without touching dumps or TTFT), while
// `capture` is invoked explicitly by `send-http`. Never wrap `Fetcher => Fetcher`
// middleware or maintain implicit dial hook stacks.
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
// identical value primitives. Closed-header upstreams omit `inbound.http.headers`
// contravariantly via `UPSTREAM_CLOSED_REQUEST`.
export interface UpstreamBaseRequest {
  'inbound.http.headers': HttpHeaders;
  'outbound.http.url': string;
  'outbound.http.method': string;
  'outbound.http.headers': HttpHeaders;
  'outbound.http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

// Upstreams return effective `model?: UpstreamModel` rather than billing/usage
// keys (`usageModelKey`); upstream packages never know about metering or usage.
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

export type UpstreamRequest<Op extends UpstreamOp> =
  UpstreamBaseRequest
  & { payload: UpstreamOpMap[Op]['request']['payload'] }
  & UpstreamOpMap[Op]['request'];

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
