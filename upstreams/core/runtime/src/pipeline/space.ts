import type { OperationOk } from './error.ts';
import type { OutboundHttpFramedResponse, OutboundHttpRawResponse } from './http.ts';
import type {
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolResponse,
} from './ops.ts';
import type {
  HttpCapture,
  HttpTransportFailure,
} from '../http/types.ts';
import type { UpstreamRuntimeRepo } from '../repo.ts';
import type {
  OpenAIResponsesUpstreamLinkTarget,
  OpenAIResponsesUpstreamSessionMode,
  UpstreamResponsesSessionStore,
} from '../responses-session.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  defineSpace,
  optional,
  required,
  type HttpHeaders,
  type Pipeline,
  type Result,
  type Space,
} from '@floway-dev/pipeline';
import type { HttpRequestBody, LazyTextBlobStore, UnspilledText } from '@floway-dev/protocols/common';
import type { UpstreamSnapshot, UpstreamModel } from '@floway-dev/upstream-shared';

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
  readonly responsesSession?: UpstreamResponsesSessionStore;
  readonly fileStore?: LazyTextBlobStore;
}

interface UpstreamRequest {
  'inbound.http.headers': HttpHeaders;
  'outbound.http.url': string;
  'outbound.http.method': string;
  'outbound.http.headers': HttpHeaders;
  'outbound.http.body': HttpRequestBody;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

interface UpstreamResponse {
  'outbound.http.raw': Result<OutboundHttpRawResponse, HttpTransportFailure>;
  'outbound.http.framed': Result<OutboundHttpFramedResponse, HttpTransportFailure>;
  // Monotonic `performance.now()` timestamp emitted by `send-http` whenever an
  // outbound HTTP dial is initiated (both on response arrival and on post-dial
  // transport/abort failures; omitted on pre-dial abort).
  'outbound.http.dialStartedAt': number;
}

export type ProtocolOperationResult<Op extends ProtocolOp> =
  Result<OperationOk<ProtocolResponse<Op>>, ProtocolOperationError<Op>>;

type ProtocolOpSpaceResponse<Op extends ProtocolOp> =
  Op extends 'openaiResponses'
    ? {
        response: ProtocolOperationResult<'openaiResponses'>;
        'openaiResponses.stateful.linkTarget': OpenAIResponsesUpstreamLinkTarget;
      }
    : { response: ProtocolOperationResult<Op> };

// Unified upstream infrastructure vocabulary: target snapshot/model, inbound
// client headers, outbound HTTP transport keys, and `UpstreamServices`.
// Key presence for a specific pipeline (such as whether `inbound.http.headers`
// enters it) is declared in `compose({ request, response })` and verified by
// `compile()`. Additional Space tokens composed alongside `upstreamSpace` and
// `protocolOpSpaces[op]` are reserved for provider-private keys.
export const upstreamSpace: Space<UpstreamRequest, UpstreamResponse, UpstreamServices> =
  defineSpace<UpstreamRequest, UpstreamResponse, UpstreamServices>();

type ProtocolOpSpaceRequest<Op extends ProtocolOp> =
  & ProtocolOpMap[Op]['request']
  & {
    'payload.unspilled': UnspilledText<ProtocolOpMap[Op]['request']['payload']>;
  }
  & (Op extends 'openaiResponses'
    ? { 'openaiResponses.stateful.upstreamMode': OpenAIResponsesUpstreamSessionMode }
    : Record<never, never>);

type ProtocolOpSpaceMap = {
  readonly [Op in ProtocolOp]: Space<ProtocolOpSpaceRequest<Op>, ProtocolOpSpaceResponse<Op>>;
};

// Pure service-free protocol op vocabularies (`payload`, `response`, and
// op-specific request/response slots), shared by upstream and gateway pipelines.
export const protocolOpSpaces: ProtocolOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<ProtocolOpSpaceRequest<'openaiChatCompletions'>, ProtocolOpSpaceResponse<'openaiChatCompletions'>>(),
  openaiResponses: defineSpace<ProtocolOpSpaceRequest<'openaiResponses'>, ProtocolOpSpaceResponse<'openaiResponses'>>(),
  anthropicMessages: defineSpace<ProtocolOpSpaceRequest<'anthropicMessages'>, ProtocolOpSpaceResponse<'anthropicMessages'>>(),
  anthropicMessagesCountTokens: defineSpace<ProtocolOpSpaceRequest<'anthropicMessagesCountTokens'>, ProtocolOpSpaceResponse<'anthropicMessagesCountTokens'>>(),
  geminiGenerateContent: defineSpace<ProtocolOpSpaceRequest<'geminiGenerateContent'>, ProtocolOpSpaceResponse<'geminiGenerateContent'>>(),
  geminiGenerateContentCountTokens: defineSpace<ProtocolOpSpaceRequest<'geminiGenerateContentCountTokens'>, ProtocolOpSpaceResponse<'geminiGenerateContentCountTokens'>>(),
  openaiCompletions: defineSpace<ProtocolOpSpaceRequest<'openaiCompletions'>, ProtocolOpSpaceResponse<'openaiCompletions'>>(),
  openaiEmbeddings: defineSpace<ProtocolOpSpaceRequest<'openaiEmbeddings'>, ProtocolOpSpaceResponse<'openaiEmbeddings'>>(),
  openaiImagesGenerations: defineSpace<ProtocolOpSpaceRequest<'openaiImagesGenerations'>, ProtocolOpSpaceResponse<'openaiImagesGenerations'>>(),
  openaiImagesEdits: defineSpace<ProtocolOpSpaceRequest<'openaiImagesEdits'>, ProtocolOpSpaceResponse<'openaiImagesEdits'>>(),
  openaiAudioTranscriptions: defineSpace<ProtocolOpSpaceRequest<'openaiAudioTranscriptions'>, ProtocolOpSpaceResponse<'openaiAudioTranscriptions'>>(),
  rerank: defineSpace<ProtocolOpSpaceRequest<'rerank'>, ProtocolOpSpaceResponse<'rerank'>>(),
  decision: defineSpace<ProtocolOpSpaceRequest<'decision'>, ProtocolOpSpaceResponse<'decision'>>(),
  alphaSearch: defineSpace<ProtocolOpSpaceRequest<'alphaSearch'>, ProtocolOpSpaceResponse<'alphaSearch'>>(),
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

export const UPSTREAM_OPENAI_RESPONSES_REQUEST = {
  ...UPSTREAM_REQUEST,
  action: required,
  'openaiResponses.stateful.upstreamMode': optional,
} as const;

export const OPERATION_RESPONSE = {
  response: required,
  'outbound.http.dialStartedAt': optional,
} as const;

export const OPERATION_OPENAI_RESPONSES_RESPONSE = {
  ...OPERATION_RESPONSE,
  'openaiResponses.stateful.linkTarget': optional,
} as const;

export type UpstreamPipelineRequest<Op extends ProtocolOp> =
  & Pick<UpstreamRequest, 'upstream' | 'model' | 'inbound.http.headers'>
  & ProtocolOpMap[Op]['request']
  & (Op extends 'openaiResponses'
    ? { readonly 'openaiResponses.stateful.upstreamMode'?: OpenAIResponsesUpstreamSessionMode }
    : Record<never, never>);

export type OperationResponse<Op extends ProtocolOp> =
  & {
    readonly response: ProtocolOperationResult<Op>;
    readonly 'outbound.http.dialStartedAt'?: number;
  }
  & (Op extends 'openaiResponses'
    ? { readonly 'openaiResponses.stateful.linkTarget'?: OpenAIResponsesUpstreamLinkTarget }
    : Record<never, never>);

export type UpstreamPipeline<
  Op extends ProtocolOp,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<UpstreamPipelineRequest<Op>, OperationResponse<Op>, S>;

export type UpstreamPipelineMap = {
  readonly [Op in ProtocolOp]?: UpstreamPipeline<Op, UpstreamServices>;
};
