import type { OperationError } from './error.ts';
import type { HttpTransportFailure } from '../http/types.ts';
import type { Result, Stream } from '@floway-dev/pipeline';
import type { AlphaSearchPayload } from '@floway-dev/protocols/alpha-search';
import {
  decodeAnthropicError,
  decodeAnthropicMessagesStream,
  type AnthropicErrorBody,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  decodeOpenAIError,
  type BufferedHttpBody,
  type DecodedProtocolError,
  type OpenAIErrorBody,
  type ProtocolStreamError,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import {
  decodeGeminiGenerateContentError,
  decodeGeminiGenerateContentStream,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  decodeOpenAIAudioTranscriptionsStream,
  type OpenAIAudioTranscriptionRequest,
  type OpenAIAudioTranscriptionStreamItem,
} from '@floway-dev/protocols/openai-audio';
import {
  decodeOpenAIChatCompletionsStream,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  decodeOpenAICompletionsStream,
  type OpenAICompletionsPayload,
  type OpenAICompletionsResult,
  type OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import {
  decodeOpenAIImagesStream,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  decodeOpenAIResponsesError,
  decodeOpenAIResponsesStream,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesErrorBody,
  type OpenAIResponsesStreamEventEx,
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
    readonly request: { payload: AlphaSearchPayload };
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

export type UpstreamOpStreamCodec<Op extends UpstreamOp> = (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportFailure>>,
  context: {
    readonly payload: UpstreamOpMap[Op]['request']['payload'];
    readonly signal: AbortSignal;
  },
) => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>;

export interface UpstreamOpResponseCodec<Op extends UpstreamOp> {
  readonly decodeStream?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : UpstreamOpStreamCodec<Op>;
  readonly scalarMode?: [UpstreamResult<Op>] extends [never]
    ? never
    : [UpstreamResult<Op>] extends [BufferedHttpBody]
        ? 'buffered'
        : 'json-object';
  readonly decodeError?: (
    body: BufferedHttpBody,
  ) => DecodedProtocolError<UpstreamProtocolError<Op>> | null;
}

export type UpstreamOpCodecMap = {
  readonly [Op in UpstreamOp]: UpstreamOpResponseCodec<Op>;
};

export const UPSTREAM_OP_CODECS: UpstreamOpCodecMap = Object.freeze<UpstreamOpCodecMap>({
  openaiChatCompletions: {
    decodeStream: (frames, { payload, signal }) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: payload.n ?? 1,
    }),
    decodeError: decodeOpenAIError,
  },
  openaiResponses: {
    decodeStream: (frames, { signal }) => decodeOpenAIResponsesStream(frames, { signal }),
    decodeError: decodeOpenAIResponsesError,
  },
  openaiResponsesCompact: {
    scalarMode: 'json-object',
    decodeError: decodeOpenAIError,
  },
  anthropicMessages: {
    decodeStream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
    decodeError: decodeAnthropicError,
  },
  anthropicMessagesCountTokens: {
    scalarMode: 'json-object',
    decodeError: decodeAnthropicError,
  },
  geminiGenerateContent: {
    decodeStream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
    decodeError: decodeGeminiGenerateContentError,
  },
  geminiGenerateContentCountTokens: {
    scalarMode: 'json-object',
    decodeError: decodeGeminiGenerateContentError,
  },
  openaiCompletions: {
    decodeStream: (frames, { signal }) => decodeOpenAICompletionsStream(frames, { signal }),
    scalarMode: 'json-object',
    decodeError: decodeOpenAIError,
  },
  openaiEmbeddings: {
    scalarMode: 'json-object',
    decodeError: decodeOpenAIError,
  },
  openaiImagesGenerations: {
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    scalarMode: 'json-object',
    decodeError: decodeOpenAIError,
  },
  openaiImagesEdits: {
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    scalarMode: 'json-object',
    decodeError: decodeOpenAIError,
  },
  openaiAudioTranscriptions: {
    decodeStream: (frames, { signal }) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    scalarMode: 'buffered',
    decodeError: decodeOpenAIError,
  },
  rerank: {
    scalarMode: 'buffered',
  },
  decision: {
    scalarMode: 'buffered',
  },
  alphaSearch: {
    scalarMode: 'buffered',
    decodeError: decodeOpenAIError,
  },
});
