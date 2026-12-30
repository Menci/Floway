import {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
} from '../http/body.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../http/types.ts';
import { protocolError, rawError, transportError, type OperationError } from './error.ts';
import { isJsonObject, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  getHeader,
  ok,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  type AnthropicErrorBodyEx,
  type AnthropicMessagesCountTokensResultEx,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
  decodeAnthropicError,
  decodeAnthropicMessagesStream,
} from '@floway-dev/protocols/anthropic-messages';
import {
  decodeOpenAIError,
  splitInclusiveInputTokens,
  type BufferedHttpBody,
  type DecodedProtocolError,
  type GoogleRpcErrorResponse,
  type OpenAIErrorBodyEx,
  type ProtocolStreamError,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import {
  decodeGeminiGenerateContentError,
  decodeGeminiGenerateContentStream,
  type GeminiGenerateContentCountTokensResult,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import {
  decodeOpenAIAudioSpeechBytesStream,
  decodeOpenAIAudioSpeechStream,
  decodeOpenAIAudioTranscriptionsStream,
  type OpenAIAudioSpeechPayload,
  type OpenAIAudioSpeechStreamItem,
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
import type {
  OpenAIEmbeddingsPayload,
  OpenAIEmbeddingsResultEx,
} from '@floway-dev/protocols/openai-embeddings';
import {
  decodeOpenAIImagesStream,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  decodeOpenAIResponsesError,
  decodeOpenAIResponsesStream,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesInputTokensResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { RerankErrorBody } from '@floway-dev/protocols/rerank';
import {
  parseDecisionResponse,
  type CanonicalDecisionRequest,
  type CanonicalDecisionResponse,
} from '@floway-dev/translate/decision';
import {
  parseRerankResponse,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/translate/rerank';
import {
  requireDecisionTarget,
  requireRerankTarget,
  type UpstreamModel,
} from '@floway-dev/upstream-shared';

// Stream `Err` represents transport, framing, parse, premature-EOF, or abort
// failures; syntactically valid protocol wire error events stay `Ok` items.
export type OperationStreamError = ProtocolStreamError<HttpTransportFailure>;

export type OpenAIResponsesAction = 'generate' | 'compact';

// Canonical op descriptor table:
// - `request` holds all op-specific request fields as equal siblings (`payload`
//   has the same status as `anthropicBeta` and `action`), and every internal
//   payload omits model selection so Gemini shares the exact same upstream
//   contract as all other protocols between edge URL parsing and outbound URL
//   formatting.
// - `response` declares each op's protocol response directly (stream, scalar,
//   or union).
export interface ProtocolOpMap {
  readonly openaiChatCompletions: {
    readonly request: { payload: OpenAIChatCompletionsPayloadEx<TextValue> };
    readonly response: Stream<OpenAIChatCompletionsStreamEventEx, OperationStreamError>;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiResponses: {
    readonly request: {
      payload: CanonicalOpenAIResponsesPayload<TextValue>;
      action: OpenAIResponsesAction;
    };
    readonly response: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>;
    readonly error: OpenAIResponsesErrorBodyEx;
  };
  readonly openaiResponsesInputTokens: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload<TextValue> };
    readonly response: OpenAIResponsesInputTokensResultEx;
    readonly error: OpenAIResponsesErrorBodyEx;
  };
  readonly anthropicMessages: {
    readonly request: {
      payload: AnthropicMessagesPayload<TextValue>;
      anthropicBeta: readonly string[];
    };
    readonly response: Stream<AnthropicMessagesStreamEventEx, OperationStreamError>;
    readonly error: AnthropicErrorBodyEx;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: {
      payload: AnthropicMessagesPayload<TextValue>;
      anthropicBeta: readonly string[];
    };
    readonly response: AnthropicMessagesCountTokensResultEx;
    readonly error: AnthropicErrorBodyEx;
  };
  readonly geminiGenerateContent: {
    readonly request: { payload: GeminiGenerateContentPayload<TextValue> };
    readonly response: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>;
    readonly error: GoogleRpcErrorResponse;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: { payload: GeminiGenerateContentPayload<TextValue> };
    readonly response: GeminiGenerateContentCountTokensResult;
    readonly error: GoogleRpcErrorResponse;
  };
  readonly openaiCompletions: {
    readonly request: { payload: OpenAICompletionsPayload };
    readonly response: Stream<OpenAICompletionsStreamEventEx, OperationStreamError> | OpenAICompletionsResult;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiEmbeddings: {
    readonly request: { payload: OpenAIEmbeddingsPayload };
    readonly response: OpenAIEmbeddingsResultEx;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiImagesGenerations: {
    readonly request: { payload: OpenAIImagesGenerationsPayload };
    readonly response: Stream<OpenAIImagesStreamItem, OperationStreamError> | OpenAIImagesResultEx;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiImagesEdits: {
    readonly request: { payload: OpenAIImagesEditsRequest };
    readonly response: Stream<OpenAIImagesStreamItem, OperationStreamError> | OpenAIImagesResultEx;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiAudioSpeech: {
    readonly request: { payload: OpenAIAudioSpeechPayload };
    readonly response: Stream<OpenAIAudioSpeechStreamItem, OperationStreamError>;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: { payload: OpenAIAudioTranscriptionRequest };
    readonly response: Stream<OpenAIAudioTranscriptionStreamItem, OperationStreamError> | BufferedHttpBody;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly rerank: {
    readonly request: { payload: CanonicalRerankRequest };
    readonly response: CanonicalRerankResponse;
    readonly error: RerankErrorBody;
  };
  readonly decision: {
    readonly request: { payload: CanonicalDecisionRequest };
    readonly response: CanonicalDecisionResponse;
    readonly error: OpenAIErrorBodyEx | GoogleRpcErrorResponse;
  };
  readonly alphaSearch: {
    readonly request: { payload: OpenAIAlphaSearchPayload };
    readonly response: BufferedHttpBody;
    readonly error: OpenAIErrorBodyEx;
  };
}

export type ProtocolOp = keyof ProtocolOpMap;
export type ProtocolResponse<Op extends ProtocolOp> = ProtocolOpMap[Op]['response'];
export type ProtocolStreamEvent<Op extends ProtocolOp> =
  [Extract<ProtocolOpMap[Op]['response'], Stream<any, any>>] extends [never]
    ? never
    : Extract<ProtocolOpMap[Op]['response'], Stream<any, any>> extends Stream<infer TEvent, any>
      ? TEvent
      : never;
export type ProtocolScalarResponse<Op extends ProtocolOp> =
  Exclude<ProtocolOpMap[Op]['response'], Stream<any, any>>;
export type ProtocolStreamOp = {
  [Op in ProtocolOp]: [ProtocolStreamEvent<Op>] extends [never] ? never : Op;
}[ProtocolOp];
export type ProtocolError<Op extends ProtocolOp> = ProtocolOpMap[Op]['error'];
export type ProtocolOperationError<Op extends ProtocolOp> = OperationError<ProtocolError<Op>>;

export interface DecodeProtocolContext<Op extends ProtocolOp> {
  readonly req: {
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap[Op]['request']['payload'];
  };
  readonly head: HttpResponseHead;
}

export type DecodeProtocolStreamFn<Op extends ProtocolOp> = (
  context: DecodeProtocolContext<Op>,
) => (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportFailure>>,
  signal: AbortSignal,
) => AsyncIterable<Result<ProtocolStreamEvent<Op>, OperationStreamError>>;

export interface DecodeProtocolRawStreamContext<Op extends ProtocolOp>
  extends DecodeProtocolContext<Op> {
  readonly scope: Scope;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

export type DecodeProtocolRawStreamFn<Op extends ProtocolOp> = (
  context: DecodeProtocolRawStreamContext<Op>,
) => Promise<Result<ProtocolResponse<Op>, OperationError<never>>> | Result<ProtocolResponse<Op>, OperationError<never>>;

export type DecodeProtocolScalarFn<Op extends ProtocolOp> = (
  body: BufferedHttpBody,
  context: DecodeProtocolContext<Op>,
) => Result<ProtocolScalarResponse<Op>, OperationError<never>>;

type ProtocolOpBodyDecoders<Op extends ProtocolOp> =
  [ProtocolStreamEvent<Op>] extends [never]
    ? {
        readonly decodeStream?: never;
        readonly decodeRawStream?: never;
        readonly decodeScalar: DecodeProtocolScalarFn<Op>;
      }
    : [ProtocolScalarResponse<Op>] extends [never]
        ? [ProtocolStreamEvent<Op>] extends [Uint8Array]
            ? {
                readonly decodeStream?: DecodeProtocolStreamFn<Op>;
                readonly decodeRawStream: DecodeProtocolRawStreamFn<Op>;
                readonly decodeScalar?: never;
              }
            : {
                readonly decodeStream: DecodeProtocolStreamFn<Op>;
                readonly decodeRawStream?: DecodeProtocolRawStreamFn<Op>;
                readonly decodeScalar?: never;
              }
        : {
            readonly decodeStream: DecodeProtocolStreamFn<Op>;
            readonly decodeRawStream?: never;
            readonly decodeScalar: DecodeProtocolScalarFn<Op>;
          };

export type ProtocolOpSpec<Op extends ProtocolOp> = {
  readonly slug: string;
  readonly decodeError?: (
    body: BufferedHttpBody,
  ) => DecodedProtocolError<ProtocolError<Op>> | null;
} & ProtocolOpBodyDecoders<Op>;

const decodeJsonObject = <T>(
  body: BufferedHttpBody,
  { head }: { readonly head: HttpResponseHead },
): Result<T, OperationError<never>> => {
  const parsed = decodeJsonObjectFromBufferedBody<T>(body, head);
  return parsed.ok ? parsed : transportError(parsed.error, head);
};

const passthroughBufferedBody = (body: BufferedHttpBody): Result<BufferedHttpBody, never> => ok(body);

const contractTransportError = (
  head: HttpResponseHead,
  body: BufferedHttpBody,
  message: string,
  cause?: unknown,
): Result<never, OperationError<never>> => transportError(
  new UpstreamContractError(message, {
    status: head.status,
    contentType: getHeader(head.headers, 'content-type') ?? null,
    bodySnippet: formatBufferedBodySnippet(body),
    headers: head.headers,
    ...(cause === undefined ? {} : { cause }),
  }),
  head,
);

const decodeDecisionScalar: DecodeProtocolScalarFn<'decision'> = (body, { req, head }) => {
  const decisionTarget = requireDecisionTarget(req.model);
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return contractTransportError(
      head,
      body,
      body.kind !== 'json'
        ? 'Decision response body must be valid JSON'
        : 'Decision response body must be an object',
    );
  }
  try {
    const parsed = parseDecisionResponse(decisionTarget.protocol, body.value);
    if (parsed.usage.inputTokens !== undefined) {
      splitInclusiveInputTokens(
        parsed.usage.inputTokens,
        parsed.usage.cachedTokens,
        parsed.usage.cacheWriteTokens,
      );
    }
    return ok(parsed);
  } catch (error) {
    return contractTransportError(
      head,
      body,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
};

const decodeRerankScalar: DecodeProtocolScalarFn<'rerank'> = (body, { req, head }) => {
  const rerankTarget = requireRerankTarget(req.model);
  if (body.kind !== 'json') {
    return contractTransportError(head, body, 'Rerank response body must be valid JSON');
  }
  try {
    return ok(parseRerankResponse(rerankTarget.protocol, body.value));
  } catch (error) {
    return contractTransportError(
      head,
      body,
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
};

type ProtocolOpSpecs = {
  readonly [Op in ProtocolOp]: ProtocolOpSpec<Op>;
};

export const PROTOCOL_OPS: ProtocolOpSpecs = Object.freeze<ProtocolOpSpecs>({
  openaiChatCompletions: {
    slug: 'openai-chat-completions',
    decodeStream: ({ req }) => {
      const expectedChoices = readSafeJsonInteger(req.payload.n) ?? 1;
      return (frames, signal) => decodeOpenAIChatCompletionsStream(frames, {
        signal,
        expectedChoices,
      });
    },
    decodeError: decodeOpenAIError,
  },
  openaiResponses: {
    slug: 'openai-responses',
    decodeStream: () => (frames, signal) => decodeOpenAIResponsesStream(frames, { signal }),
    decodeError: decodeOpenAIResponsesError,
  },
  openaiResponsesInputTokens: {
    slug: 'openai-responses-input-tokens',
    decodeScalar: decodeJsonObject<OpenAIResponsesInputTokensResultEx>,
    decodeError: decodeOpenAIResponsesError,
  },
  anthropicMessages: {
    slug: 'anthropic-messages',
    decodeStream: () => (frames, signal) => decodeAnthropicMessagesStream(frames, { signal }),
    decodeError: decodeAnthropicError,
  },
  anthropicMessagesCountTokens: {
    slug: 'anthropic-messages-count-tokens',
    decodeScalar: decodeJsonObject<AnthropicMessagesCountTokensResultEx>,
    decodeError: decodeAnthropicError,
  },
  geminiGenerateContent: {
    slug: 'gemini-generate-content',
    decodeStream: () => (frames, signal) => decodeGeminiGenerateContentStream(frames, { signal }),
    decodeError: decodeGeminiGenerateContentError,
  },
  geminiGenerateContentCountTokens: {
    slug: 'gemini-generate-content-count-tokens',
    decodeScalar: decodeJsonObject<GeminiGenerateContentCountTokensResult>,
    decodeError: decodeGeminiGenerateContentError,
  },
  openaiCompletions: {
    slug: 'openai-completions',
    decodeStream: () => (frames, signal) => decodeOpenAICompletionsStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAICompletionsResult>,
    decodeError: decodeOpenAIError,
  },
  openaiEmbeddings: {
    slug: 'openai-embeddings',
    decodeScalar: decodeJsonObject<OpenAIEmbeddingsResultEx>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesGenerations: {
    slug: 'openai-images-generations',
    decodeStream: () => (frames, signal) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAIImagesResultEx>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesEdits: {
    slug: 'openai-images-edits',
    decodeStream: () => (frames, signal) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAIImagesResultEx>,
    decodeError: decodeOpenAIError,
  },
  openaiAudioSpeech: {
    slug: 'openai-audio-speech',
    decodeStream: () => (frames, signal) => decodeOpenAIAudioSpeechStream(frames, { signal }),
    decodeRawStream: ({ scope, body }) => {
      if (body === null) {
        return ok(createStream(scope, () => (async function* () {})()));
      }
      return ok(createStream(scope, producer => (async function* () {
        const reader = producer.open(body);
        try {
          yield* decodeOpenAIAudioSpeechBytesStream(reader, { signal: producer.signal });
        } finally {
          reader.discard();
        }
      })(), { moveResources: [body] }));
    },
    decodeError: decodeOpenAIError,
  },
  openaiAudioTranscriptions: {
    slug: 'openai-audio-transcriptions',
    decodeStream: () => (frames, signal) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    decodeScalar: passthroughBufferedBody,
    decodeError: decodeOpenAIError,
  },
  rerank: {
    slug: 'rerank',
    decodeScalar: decodeRerankScalar,
  },
  decision: {
    slug: 'decision',
    decodeScalar: decodeDecisionScalar,
  },
  alphaSearch: {
    slug: 'alpha-search',
    decodeScalar: passthroughBufferedBody,
    decodeError: decodeOpenAIError,
  },
});

export const decodeProtocolErrorBody = <Op extends ProtocolOp>(
  op: Op,
  head: HttpResponseHead,
  body: BufferedHttpBody,
): Result<never, ProtocolOperationError<Op>> => {
  const decoded = PROTOCOL_OPS[op].decodeError?.(body) ?? null;
  return decoded === null
    ? rawError(head, body)
    : protocolError(head.status, decoded.error, head.headers);
};
