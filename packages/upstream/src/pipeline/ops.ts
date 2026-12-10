import type { OperationError } from './error.ts';
import { parseJsonObjectFromBufferedBody } from '../http/body.ts';
import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import type { UpstreamModel } from '../model.ts';
import type { UpstreamSnapshot } from '../record.ts';
import type { Result, Stream } from '@floway-dev/pipeline';
import {
  decodeAnthropicError,
  decodeAnthropicMessagesStream,
  type AnthropicErrorBody,
  type AnthropicMessagesPayloadEx,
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
  type GeminiGenerateContentPayloadEx,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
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
export type OperationStreamError = ProtocolStreamError<HttpTransportFailure>;

// Canonical op descriptor table:
// - `request` holds all op-specific request fields as equal siblings (`payload`
//   has the same status as `anthropicBeta`, etc.), and every internal payload
//   omits model selection so Gemini shares the exact same upstream contract as
//   all other protocols between edge URL parsing and outbound URL formatting.
// - `response` declares each op's protocol response directly (stream, scalar,
//   or union).
export interface ProtocolOpMap {
  readonly openaiChatCompletions: {
    readonly request: { payload: OpenAIChatCompletionsPayloadEx };
    readonly response: Stream<OpenAIChatCompletionsStreamEventEx, OperationStreamError>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiResponses: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>;
    readonly error: OpenAIResponsesErrorBody;
  };
  readonly openaiResponsesCompact: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: OpenAIResponsesCompactionResultEx;
    readonly error: OpenAIErrorBody;
  };
  readonly anthropicMessages: {
    readonly request: {
      payload: AnthropicMessagesPayloadEx;
      anthropicBeta: readonly string[];
    };
    readonly response: Stream<AnthropicMessagesStreamEventEx, OperationStreamError>;
    readonly error: AnthropicErrorBody;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: {
      payload: AnthropicMessagesPayloadEx;
      anthropicBeta: readonly string[];
    };
    readonly response: Record<string, unknown>;
    readonly error: AnthropicErrorBody;
  };
  readonly geminiGenerateContent: {
    readonly request: { payload: GeminiGenerateContentPayloadEx };
    readonly response: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>;
    readonly error: GeminiGenerateContentErrorResponse;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: { payload: GeminiGenerateContentPayloadEx };
    readonly response: Record<string, unknown>;
    readonly error: GeminiGenerateContentErrorResponse;
  };
  readonly openaiCompletions: {
    readonly request: { payload: OpenAICompletionsPayload };
    readonly response: Stream<OpenAICompletionsStreamEventEx, OperationStreamError> | OpenAICompletionsResult;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiEmbeddings: {
    readonly request: { payload: OpenAIEmbeddingsPayload };
    readonly response: Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiImagesGenerations: {
    readonly request: { payload: OpenAIImagesGenerationsPayload };
    readonly response: Stream<OpenAIImagesStreamItem, OperationStreamError> | Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiImagesEdits: {
    readonly request: { payload: OpenAIImagesEditsRequest };
    readonly response: Stream<OpenAIImagesStreamItem, OperationStreamError> | Record<string, unknown>;
    readonly error: OpenAIErrorBody;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: { payload: OpenAIAudioTranscriptionRequest };
    readonly response: Stream<OpenAIAudioTranscriptionStreamItem, OperationStreamError> | BufferedHttpBody;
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
    readonly request: { payload: OpenAIAlphaSearchPayload };
    readonly response: BufferedHttpBody;
    readonly error: OpenAIErrorBody;
  };
}

export type ProtocolOp = keyof ProtocolOpMap;
export type ProtocolResponse<Op extends ProtocolOp> = ProtocolOpMap[Op]['response'];
export type ProtocolStreamEvent<Op extends ProtocolOp> =
  Extract<ProtocolOpMap[Op]['response'], Stream<any, any>> extends Stream<infer TEvent, any>
    ? TEvent
    : never;
export type ProtocolScalarResponse<Op extends ProtocolOp> =
  Exclude<ProtocolOpMap[Op]['response'], Stream<any, any>>;
export type ProtocolStreamOp = {
  [Op in ProtocolOp]: [ProtocolStreamEvent<Op>] extends [never] ? never : Op;
}[ProtocolOp];
export type ProtocolError<Op extends ProtocolOp> = ProtocolOpMap[Op]['error'];
export type ProtocolOperationError<Op extends ProtocolOp> = OperationError<ProtocolError<Op>>;

export interface DecodeProtocolStepRequest<Op extends ProtocolOp> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
}

export interface DecodeProtocolStreamContext<Op extends ProtocolOp> {
  readonly req: DecodeProtocolStepRequest<Op>;
  readonly head: HttpResponseHead;
  readonly signal: AbortSignal;
}

export interface DecodeProtocolScalarContext<Op extends ProtocolOp> {
  readonly req: DecodeProtocolStepRequest<Op>;
  readonly head: HttpResponseHead;
}

export type DecodeProtocolStreamFn<Op extends ProtocolOp> = (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportFailure>>,
  context: DecodeProtocolStreamContext<Op>,
) => AsyncIterable<Result<ProtocolStreamEvent<Op>, OperationStreamError>>;

export type DecodeProtocolScalarFn<Op extends ProtocolOp> = (
  body: BufferedHttpBody,
  context: DecodeProtocolScalarContext<Op>,
) => ProtocolScalarResponse<Op>;

export interface ProtocolOpSpec<Op extends ProtocolOp> {
  readonly slug: string;
  readonly decodeStream?: DecodeProtocolStreamFn<Op>;
  readonly decodeScalar?: DecodeProtocolScalarFn<Op>;
  readonly decodeError?: (
    body: BufferedHttpBody,
  ) => DecodedProtocolError<ProtocolError<Op>> | null;
}

const decodeJsonObject = <T>(
  body: BufferedHttpBody,
  { head }: { readonly head: HttpResponseHead },
): T => parseJsonObjectFromBufferedBody<T>(body, head);

const passthroughBufferedBody = (body: BufferedHttpBody): BufferedHttpBody => body;

type ProtocolOpSpecs = {
  readonly [Op in ProtocolOp]: ProtocolOpSpec<Op>;
};

export const PROTOCOL_OPS: ProtocolOpSpecs = Object.freeze<ProtocolOpSpecs>({
  openaiChatCompletions: {
    slug: 'openai-chat-completions',
    decodeStream: (frames, { req, signal }) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: req.payload.n ?? 1,
    }),
    decodeError: decodeOpenAIError,
  },
  openaiResponses: {
    slug: 'openai-responses',
    decodeStream: (frames, { signal }) => decodeOpenAIResponsesStream(frames, { signal }),
    decodeError: decodeOpenAIResponsesError,
  },
  openaiResponsesCompact: {
    slug: 'openai-responses-compact',
    decodeScalar: decodeJsonObject<OpenAIResponsesCompactionResultEx>,
    decodeError: decodeOpenAIError,
  },
  anthropicMessages: {
    slug: 'anthropic-messages',
    decodeStream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
    decodeError: decodeAnthropicError,
  },
  anthropicMessagesCountTokens: {
    slug: 'anthropic-messages-count-tokens',
    decodeScalar: decodeJsonObject<Record<string, unknown>>,
    decodeError: decodeAnthropicError,
  },
  geminiGenerateContent: {
    slug: 'gemini-generate-content',
    decodeStream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
    decodeError: decodeGeminiGenerateContentError,
  },
  geminiGenerateContentCountTokens: {
    slug: 'gemini-generate-content-count-tokens',
    decodeScalar: decodeJsonObject<Record<string, unknown>>,
    decodeError: decodeGeminiGenerateContentError,
  },
  openaiCompletions: {
    slug: 'openai-completions',
    decodeStream: (frames, { signal }) => decodeOpenAICompletionsStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAICompletionsResult>,
    decodeError: decodeOpenAIError,
  },
  openaiEmbeddings: {
    slug: 'openai-embeddings',
    decodeScalar: decodeJsonObject<Record<string, unknown>>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesGenerations: {
    slug: 'openai-images-generations',
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<Record<string, unknown>>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesEdits: {
    slug: 'openai-images-edits',
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<Record<string, unknown>>,
    decodeError: decodeOpenAIError,
  },
  openaiAudioTranscriptions: {
    slug: 'openai-audio-transcriptions',
    decodeStream: (frames, { signal }) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    decodeScalar: passthroughBufferedBody,
    decodeError: decodeOpenAIError,
  },
  rerank: {
    slug: 'rerank',
    decodeScalar: passthroughBufferedBody,
  },
  decision: {
    slug: 'decision',
    decodeScalar: passthroughBufferedBody,
  },
  alphaSearch: {
    slug: 'alpha-search',
    decodeScalar: passthroughBufferedBody,
    decodeError: decodeOpenAIError,
  },
});
