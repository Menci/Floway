import type { AttemptRetentionControl } from '../attempt-retention.ts';
import type { GracefulInterruptControl } from '../graceful-interrupt.ts';
import type {
  HttpCapture,
  HttpTransportFailure,
} from '../http/types.ts';
import type { UpstreamWebSocketService } from '../outbound-websocket.ts';
import type { UpstreamRuntimeRepo } from '../repo.ts';
import type { UpstreamResponsesSessionStore } from '../responses-session.ts';
import type { OperationOk } from './error.ts';
import type { OutboundHttpResponse } from './http.ts';
import type {
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolResponse,
} from './ops.ts';
import type { Fetcher } from '@floway-dev/http';
import type { LazyTextBlobStore } from '@floway-dev/json-shared';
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
import type { HttpRequestBody } from '@floway-dev/protocols/common';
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
  readonly ws?: UpstreamWebSocketService;
  readonly gracefulInterrupt?: GracefulInterruptControl;
  readonly attemptRetention?: AttemptRetentionControl;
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
  'outbound.ws.connectionKey': string;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

interface UpstreamResponse {
  'outbound.http.response': Result<OutboundHttpResponse, HttpTransportFailure>;
  // Monotonic `performance.now()` timestamp emitted by `send-http` and
  // protocol WebSocket terminals whenever an outbound dial is initiated (both
  // on response arrival and on post-dial transport/abort failures; omitted on
  // pre-dial abort).
  'outbound.dialStartedAt': number;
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

type ProtocolOpSpaceRequest<Op extends ProtocolOp> = ProtocolOpMap[Op]['request'];

type ProtocolOpSpaceMap = {
  readonly [Op in ProtocolOp]: Space<ProtocolOpSpaceRequest<Op>, ProtocolOpResponseSlot<Op>>;
};

// Pure service-free protocol op vocabularies (`payload`, op-specific sibling
// fields such as `anthropicBeta`, and `response`), shared by upstream and
// gateway pipelines.
export const protocolOpSpaces: ProtocolOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<ProtocolOpSpaceRequest<'openaiChatCompletions'>, ProtocolOpResponseSlot<'openaiChatCompletions'>>(),
  openaiResponses: defineSpace<ProtocolOpSpaceRequest<'openaiResponses'>, ProtocolOpResponseSlot<'openaiResponses'>>(),
  openaiResponsesInputTokens: defineSpace<ProtocolOpSpaceRequest<'openaiResponsesInputTokens'>, ProtocolOpResponseSlot<'openaiResponsesInputTokens'>>(),
  anthropicMessages: defineSpace<ProtocolOpSpaceRequest<'anthropicMessages'>, ProtocolOpResponseSlot<'anthropicMessages'>>(),
  anthropicMessagesCountTokens: defineSpace<ProtocolOpSpaceRequest<'anthropicMessagesCountTokens'>, ProtocolOpResponseSlot<'anthropicMessagesCountTokens'>>(),
  geminiGenerateContent: defineSpace<ProtocolOpSpaceRequest<'geminiGenerateContent'>, ProtocolOpResponseSlot<'geminiGenerateContent'>>(),
  geminiGenerateContentCountTokens: defineSpace<ProtocolOpSpaceRequest<'geminiGenerateContentCountTokens'>, ProtocolOpResponseSlot<'geminiGenerateContentCountTokens'>>(),
  openaiCompletions: defineSpace<ProtocolOpSpaceRequest<'openaiCompletions'>, ProtocolOpResponseSlot<'openaiCompletions'>>(),
  openaiEmbeddings: defineSpace<ProtocolOpSpaceRequest<'openaiEmbeddings'>, ProtocolOpResponseSlot<'openaiEmbeddings'>>(),
  openaiImagesGenerations: defineSpace<ProtocolOpSpaceRequest<'openaiImagesGenerations'>, ProtocolOpResponseSlot<'openaiImagesGenerations'>>(),
  openaiImagesEdits: defineSpace<ProtocolOpSpaceRequest<'openaiImagesEdits'>, ProtocolOpResponseSlot<'openaiImagesEdits'>>(),
  openaiAudioSpeech: defineSpace<ProtocolOpSpaceRequest<'openaiAudioSpeech'>, ProtocolOpResponseSlot<'openaiAudioSpeech'>>(),
  openaiAudioTranscriptions: defineSpace<ProtocolOpSpaceRequest<'openaiAudioTranscriptions'>, ProtocolOpResponseSlot<'openaiAudioTranscriptions'>>(),
  rerank: defineSpace<ProtocolOpSpaceRequest<'rerank'>, ProtocolOpResponseSlot<'rerank'>>(),
  decision: defineSpace<ProtocolOpSpaceRequest<'decision'>, ProtocolOpResponseSlot<'decision'>>(),
  alphaSearch: defineSpace<ProtocolOpSpaceRequest<'alphaSearch'>, ProtocolOpResponseSlot<'alphaSearch'>>(),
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
} as const;

export const OPERATION_RESPONSE = {
  response: required,
  'outbound.dialStartedAt': optional,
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
