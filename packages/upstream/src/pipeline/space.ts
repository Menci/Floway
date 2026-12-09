import type {
  UpstreamOp,
  UpstreamOpRequestFields,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
} from './ops.ts';
import type {
  HttpCapture,
  HttpResponseHead,
  ProtocolError,
  RawHttpResponseResult,
  UpstreamHttpResponseBody,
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
import type { HttpRequestBody } from '@floway-dev/protocols/common';

// Data-plane projection of an upstream record carrying only the fields read
// during request execution and dial selection.
export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly config: unknown;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

export const toUpstreamSnapshot = (record: UpstreamRecord): UpstreamSnapshot => ({
  id: record.id,
  kind: record.kind,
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
  'http.dialStartedAt': number;
  usageModelKey: string;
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
  response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
}

export const UPSTREAM_PIPELINE_REQUEST = {
  'http.headers': required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const UPSTREAM_OPENAI_RESPONSES_REQUEST = {
  ...UPSTREAM_PIPELINE_REQUEST,
  action: required,
} as const;

export const UPSTREAM_ANTHROPIC_MESSAGES_REQUEST = {
  ...UPSTREAM_PIPELINE_REQUEST,
  anthropicBeta: required,
} as const;

export const UPSTREAM_PIPELINE_RESPONSE = {
  'http.head': required,
  'http.dialStartedAt': optional,
  response: required,
  usageModelKey: optional,
} as const;

export type UpstreamPipelineRequest<Op extends UpstreamOp> =
  PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_PIPELINE_REQUEST> & UpstreamOpRequestFields<Op>;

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
