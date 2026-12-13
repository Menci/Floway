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
import type { UpstreamResponsesSessionStore } from '../responses-session.ts';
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
import type { HttpRequestBody, LazyTextBlobStore } from '@floway-dev/protocols/common';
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

interface ProtocolOpResponseSlot<Op extends ProtocolOp> {
  response: ProtocolOperationResult<Op>;
}

// Unified upstream infrastructure vocabulary: target snapshot/model, inbound
// client headers, outbound HTTP transport keys, and `UpstreamServices`.
// Key presence for a specific pipeline (such as whether `inbound.http.headers`
// enters it) is declared in `compose({ request, response })` and verified by
// `compile()`. Additional Space tokens composed alongside `upstreamSpace` and
// `protocolOpSpaces[op]` are reserved for provider-private keys.
export const upstreamSpace: Space<UpstreamRequest, UpstreamResponse, UpstreamServices> =
  defineSpace<UpstreamRequest, UpstreamResponse, UpstreamServices>();

type ProtocolOpSpaceMap = {
  readonly [Op in ProtocolOp]: Space<Required<ProtocolOpMap[Op]['request']>, ProtocolOpResponseSlot<Op>>;
};

// Pure service-free protocol op vocabularies (`payload`, op-specific sibling
// fields such as `anthropicBeta`, and `response`), shared by upstream and
// gateway pipelines.
export const protocolOpSpaces: ProtocolOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<Required<ProtocolOpMap['openaiChatCompletions']['request']>, ProtocolOpResponseSlot<'openaiChatCompletions'>>(),
  openaiResponses: defineSpace<Required<ProtocolOpMap['openaiResponses']['request']>, ProtocolOpResponseSlot<'openaiResponses'>>(),
  anthropicMessages: defineSpace<Required<ProtocolOpMap['anthropicMessages']['request']>, ProtocolOpResponseSlot<'anthropicMessages'>>(),
  anthropicMessagesCountTokens: defineSpace<Required<ProtocolOpMap['anthropicMessagesCountTokens']['request']>, ProtocolOpResponseSlot<'anthropicMessagesCountTokens'>>(),
  geminiGenerateContent: defineSpace<Required<ProtocolOpMap['geminiGenerateContent']['request']>, ProtocolOpResponseSlot<'geminiGenerateContent'>>(),
  geminiGenerateContentCountTokens: defineSpace<Required<ProtocolOpMap['geminiGenerateContentCountTokens']['request']>, ProtocolOpResponseSlot<'geminiGenerateContentCountTokens'>>(),
  openaiCompletions: defineSpace<Required<ProtocolOpMap['openaiCompletions']['request']>, ProtocolOpResponseSlot<'openaiCompletions'>>(),
  openaiEmbeddings: defineSpace<Required<ProtocolOpMap['openaiEmbeddings']['request']>, ProtocolOpResponseSlot<'openaiEmbeddings'>>(),
  openaiImagesGenerations: defineSpace<Required<ProtocolOpMap['openaiImagesGenerations']['request']>, ProtocolOpResponseSlot<'openaiImagesGenerations'>>(),
  openaiImagesEdits: defineSpace<Required<ProtocolOpMap['openaiImagesEdits']['request']>, ProtocolOpResponseSlot<'openaiImagesEdits'>>(),
  openaiAudioTranscriptions: defineSpace<Required<ProtocolOpMap['openaiAudioTranscriptions']['request']>, ProtocolOpResponseSlot<'openaiAudioTranscriptions'>>(),
  rerank: defineSpace<Required<ProtocolOpMap['rerank']['request']>, ProtocolOpResponseSlot<'rerank'>>(),
  decision: defineSpace<Required<ProtocolOpMap['decision']['request']>, ProtocolOpResponseSlot<'decision'>>(),
  alphaSearch: defineSpace<Required<ProtocolOpMap['alphaSearch']['request']>, ProtocolOpResponseSlot<'alphaSearch'>>(),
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
  mode1UpstreamResponseId: optional,
} as const;

export const OPERATION_RESPONSE = {
  response: required,
  'outbound.http.dialStartedAt': optional,
} as const;

export type UpstreamPipelineRequest<Op extends ProtocolOp> =
  Pick<UpstreamRequest, 'upstream' | 'model' | 'inbound.http.headers'>
  & ProtocolOpMap[Op]['request'];

export type OperationResponse<Op extends ProtocolOp> = PickSpec<
  UpstreamResponse & ProtocolOpResponseSlot<Op>,
  typeof OPERATION_RESPONSE
>;

export type UpstreamPipeline<
  Op extends ProtocolOp,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<UpstreamPipelineRequest<Op>, OperationResponse<Op>, S>;

export type UpstreamPipelineMap = {
  readonly [Op in ProtocolOp]?: UpstreamPipeline<Op, UpstreamServices>;
};
