import type { StreamTransportError } from '../http/types.ts';
import type { Stream } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { BufferedHttpBody, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type {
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
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';

export interface UpstreamOpMap {
  readonly openaiChatCompletions: {
    readonly request: { payload: OpenAIChatCompletionsPayloadEx };
    readonly event: OpenAIChatCompletionsStreamEventEx;
    readonly result: never;
  };
  readonly openaiResponses: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly event: OpenAIResponsesStreamEventEx;
    readonly result: never;
  };
  readonly openaiResponsesCompact: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly event: never;
    readonly result: OpenAIResponsesCompactionResultEx;
  };
  readonly anthropicMessages: {
    readonly request: {
      payload: AnthropicMessagesPayload;
      anthropicBeta: readonly string[];
    };
    readonly event: AnthropicMessagesStreamEventEx;
    readonly result: never;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: {
      payload: AnthropicMessagesPayload;
      anthropicBeta: readonly string[];
    };
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly geminiGenerateContent: {
    readonly request: { payload: GeminiGenerateContentPayload };
    readonly event: GeminiGenerateContentStreamEvent;
    readonly result: never;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: { payload: GeminiGenerateContentPayload };
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiCompletions: {
    readonly request: { payload: OpenAICompletionsPayload };
    readonly event: OpenAICompletionsStreamEventEx;
    readonly result: OpenAICompletionsResult;
  };
  readonly openaiEmbeddings: {
    readonly request: { payload: OpenAIEmbeddingsPayload };
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesGenerations: {
    readonly request: { payload: OpenAIImagesGenerationsPayload };
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesEdits: {
    readonly request: { payload: OpenAIImagesEditsRequest };
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: { payload: OpenAIAudioTranscriptionRequest };
    readonly event: OpenAIAudioTranscriptionStreamItem;
    readonly result: BufferedHttpBody;
  };
  readonly rerank: {
    readonly request: { payload: CanonicalRerankRequest };
    readonly event: never;
    readonly result: BufferedHttpBody;
  };
  readonly decision: {
    readonly request: { payload: CanonicalDecisionRequest };
    readonly event: never;
    readonly result: BufferedHttpBody;
  };
  readonly alphaSearch: {
    readonly request: { payload: Record<string, unknown> };
    readonly event: never;
    readonly result: BufferedHttpBody;
  };
}

export type UpstreamOp = keyof UpstreamOpMap;
export type UpstreamOpRequestFields<Op extends UpstreamOp> = UpstreamOpMap[Op]['request'];
export type UpstreamRequestPayload<Op extends UpstreamOp> = UpstreamOpMap[Op]['request']['payload'];
export type UpstreamStreamEvent<Op extends UpstreamOp> = UpstreamOpMap[Op]['event'];
export type UpstreamResult<Op extends UpstreamOp> = UpstreamOpMap[Op]['result'];
export type UpstreamStreamError = ProtocolStreamError<StreamTransportError>;

export type UpstreamProtocolResponse<Op extends UpstreamOp> =
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>)
  | UpstreamResult<Op>;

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
