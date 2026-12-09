import type { OperationError } from './error.ts';
import type { HttpTransportFailure } from '../http/types.ts';
import type { Stream } from '@floway-dev/pipeline';
import type {
  AnthropicErrorBody,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type {
  BufferedHttpBody,
  OpenAIErrorBody,
  ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type {
  GeminiGenerateContentErrorResponse,
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIAudioTranscriptionRequest,
  OpenAIAudioTranscriptionStreamItem,
} from '@floway-dev/protocols/openai-audio';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsResult,
  OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesErrorBody,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';

// Stream `Err` represents transport, framing, parse, premature-EOF, or abort
// failures; syntactically valid protocol wire error events stay `Ok` items.
export type UpstreamStreamError = ProtocolStreamError<HttpTransportFailure>;

// Canonical op descriptor table:
// - `request` holds all op-specific request fields as equal siblings (`payload`
//   has the same status as `anthropicBeta`, etc.), and every internal payload
//   omits model selection so Gemini shares the exact same upstream contract as
//   all other protocols between edge URL parsing and outbound URL formatting.
// - `response` declares each op's protocol response directly (stream, scalar,
//   or union).
export interface UpstreamOpMap {
  readonly openaiChatCompletions: {
    readonly request: { payload: OpenAIChatCompletionsPayloadEx };
    readonly response: Stream<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiResponses: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: Stream<OpenAIResponsesStreamEventEx, UpstreamStreamError>;
    readonly error: OpenAIResponsesErrorBody;
  };
  readonly openaiResponsesCompact: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: OpenAIResponsesCompactionResultEx;
    readonly error: OpenAIErrorBody;
  };
  readonly anthropicMessages: {
    readonly request: {
      payload: AnthropicMessagesPayload;
      anthropicBeta: readonly string[];
    };
    readonly response: Stream<AnthropicMessagesStreamEventEx, UpstreamStreamError>;
    readonly error: AnthropicErrorBody;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: {
      payload: AnthropicMessagesPayload;
      anthropicBeta: readonly string[];
    };
    readonly response: Record<string, unknown>;
    readonly error: AnthropicErrorBody;
  };
  readonly geminiGenerateContent: {
    readonly request: { payload: GeminiGenerateContentPayload };
    readonly response: Stream<GeminiGenerateContentStreamEvent, UpstreamStreamError>;
    readonly error: GeminiGenerateContentErrorResponse;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: { payload: GeminiGenerateContentPayload };
    readonly response: Record<string, unknown>;
    readonly error: GeminiGenerateContentErrorResponse;
  };
  readonly openaiCompletions: {
    readonly request: { payload: OpenAICompletionsPayload };
    readonly response: Stream<OpenAICompletionsStreamEventEx, UpstreamStreamError> | OpenAICompletionsResult;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiEmbeddings: {
    readonly request: { payload: OpenAIEmbeddingsPayload };
    readonly response: Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiImagesGenerations: {
    readonly request: { payload: OpenAIImagesGenerationsPayload };
    readonly response: Stream<OpenAIImagesStreamItem, UpstreamStreamError> | Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiImagesEdits: {
    readonly request: { payload: OpenAIImagesEditsRequest };
    readonly response: Stream<OpenAIImagesStreamItem, UpstreamStreamError> | Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: { payload: OpenAIAudioTranscriptionRequest };
    readonly response: Stream<OpenAIAudioTranscriptionStreamItem, UpstreamStreamError> | BufferedHttpBody;
    readonly error: OpenAIErrorBody;
  };
  readonly rerank: {
    readonly request: { payload: CanonicalRerankRequest };
    readonly response: BufferedHttpBody;
    readonly error: OpenAIErrorBody;
  };
  readonly decision: {
    readonly request: { payload: CanonicalDecisionRequest };
    readonly response: BufferedHttpBody;
    readonly error: OpenAIErrorBody;
  };
  readonly alphaSearch: {
    readonly request: { payload: Record<string, unknown> };
    readonly response: BufferedHttpBody;
    readonly error: OpenAIErrorBody;
  };
}

export type UpstreamOp = keyof UpstreamOpMap;
export type UpstreamProtocolResponse<Op extends UpstreamOp> = UpstreamOpMap[Op]['response'];
export type UpstreamStreamEvent<Op extends UpstreamOp> =
  Extract<UpstreamOpMap[Op]['response'], Stream<any, any>> extends Stream<infer TEvent, any>
    ? TEvent
    : never;
export type UpstreamResult<Op extends UpstreamOp> =
  Exclude<UpstreamOpMap[Op]['response'], Stream<any, any>>;
export type UpstreamStreamOp = {
  [Op in UpstreamOp]: [UpstreamStreamEvent<Op>] extends [never] ? never : Op;
}[UpstreamOp];
export type UpstreamProtocolError<Op extends UpstreamOp> = UpstreamOpMap[Op]['error'];
export type UpstreamOperationError<Op extends UpstreamOp> = OperationError<UpstreamProtocolError<Op>>;

export const UPSTREAM_OP_SLUG = Object.freeze({
  openaiChatCompletions: 'openai-chat-completions',
  openaiResponses: 'openai-responses',
  openaiResponsesCompact: 'openai-responses-compact',
  anthropicMessages: 'anthropic-messages',
  anthropicMessagesCountTokens: 'anthropic-messages-count-tokens',
  geminiGenerateContent: 'gemini-generate-content',
  geminiGenerateContentCountTokens: 'gemini-generate-content-count-tokens',
  openaiCompletions: 'openai-completions',
  openaiEmbeddings: 'openai-embeddings',
  openaiImagesGenerations: 'openai-images-generations',
  openaiImagesEdits: 'openai-images-edits',
  openaiAudioTranscriptions: 'openai-audio-transcriptions',
  rerank: 'rerank',
  decision: 'decision',
  alphaSearch: 'alpha-search',
} as const satisfies Record<UpstreamOp, string>);
