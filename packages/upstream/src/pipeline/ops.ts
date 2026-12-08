import type { DownstreamHttpResponseBody, HttpTransportError } from './http.ts';
import type { OpenAIAudioTranscriptionRequest } from '../body/audio.ts';
import type { OpenAIImagesEditsRequest } from '../body/images.ts';
import type { Stream } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';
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
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';

export interface AnthropicMessagesUpstreamPayload {
  readonly body: AnthropicMessagesPayload;
  readonly anthropicBeta: readonly string[];
}

export type { OpenAIAudioTranscriptionStreamItem };

export interface UpstreamOpMap {
  readonly openaiChatCompletions: {
    readonly request: OpenAIChatCompletionsPayloadEx;
    readonly event: OpenAIChatCompletionsStreamEventEx;
    readonly result: never;
  };
  readonly openaiResponses: {
    readonly request: CanonicalOpenAIResponsesPayload;
    readonly event: OpenAIResponsesStreamEventEx;
    readonly result: never;
  };
  readonly openaiResponsesCompact: {
    readonly request: CanonicalOpenAIResponsesCompactPayload;
    readonly event: never;
    readonly result: OpenAIResponsesCompactionResultEx;
  };
  readonly anthropicMessages: {
    readonly request: AnthropicMessagesUpstreamPayload;
    readonly event: AnthropicMessagesStreamEventEx;
    readonly result: never;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: AnthropicMessagesUpstreamPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly geminiGenerateContent: {
    readonly request: GeminiGenerateContentPayload;
    readonly event: GeminiGenerateContentStreamEvent;
    readonly result: never;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: GeminiGenerateContentPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiCompletions: {
    readonly request: OpenAICompletionsPayload;
    readonly event: OpenAICompletionsStreamEventEx;
    readonly result: OpenAICompletionsResult;
  };
  readonly openaiEmbeddings: {
    readonly request: OpenAIEmbeddingsPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesGenerations: {
    readonly request: OpenAIImagesGenerationsPayload;
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesEdits: {
    readonly request: OpenAIImagesEditsRequest;
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: OpenAIAudioTranscriptionRequest;
    readonly event: OpenAIAudioTranscriptionStreamItem;
    readonly result: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
  };
  readonly rerank: {
    readonly request: CanonicalRerankRequest;
    readonly event: never;
    readonly result: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
  };
  readonly decision: {
    readonly request: CanonicalDecisionRequest;
    readonly event: never;
    readonly result: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
  };
  readonly alphaSearch: {
    readonly request: Record<string, unknown>;
    readonly event: never;
    readonly result: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
  };
}

export type UpstreamOp = keyof UpstreamOpMap;
export type UpstreamRequestPayload<Op extends UpstreamOp> = UpstreamOpMap[Op]['request'];
export type UpstreamStreamEvent<Op extends UpstreamOp> = UpstreamOpMap[Op]['event'];
export type UpstreamResult<Op extends UpstreamOp> = UpstreamOpMap[Op]['result'];
export type UpstreamStreamError = ProtocolStreamError<HttpTransportError>;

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

export type NonBillableUpstreamOp =
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens'
  | 'alphaSearch';

export const NON_BILLABLE_UPSTREAM_OPS: ReadonlySet<UpstreamOp> = new Set<NonBillableUpstreamOp>([
  'anthropicMessagesCountTokens',
  'geminiGenerateContentCountTokens',
  'alphaSearch',
]);
