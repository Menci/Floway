import { rawError, type OperationError } from './error.ts';
import { parseJsonObjectFromBufferedBody } from '../http/body.ts';
import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import type { UpstreamModel } from '../model.ts';
import type { UpstreamSnapshot } from '../record.ts';
import {
  ok,
  required,
  type PickTypedSpec,
  type RequiredSlot,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import {
  decodeAnthropicError,
  decodeAnthropicMessagesStream,
  type AnthropicErrorBodyEx,
  type AnthropicMessagesCountTokensResultEx,
  type AnthropicMessagesPayloadEx,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  decodeOpenAIError,
  isJsonObject,
  splitInclusiveInputTokens,
  type BufferedHttpBody,
  type DecodedProtocolError,
  type DecisionTarget,
  type OpenAIErrorBodyEx,
  type ProtocolStreamError,
  type RerankTarget,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  type CanonicalDecisionRequest,
  type CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
import {
  decodeGeminiGenerateContentError,
  decodeGeminiGenerateContentStream,
  type GeminiGenerateContentCountTokensResult,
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
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  parseRerankResponse,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
  type RerankErrorBody,
} from '@floway-dev/protocols/rerank';

// Stream `Err` represents transport, framing, parse, premature-EOF, or abort
// failures; syntactically valid protocol wire error events stay `Ok` items.
export type OperationStreamError = ProtocolStreamError<HttpTransportFailure>;

// Canonical op descriptor table:
// - `request` holds all op-specific request fields as equal siblings (`payload`
//   has the same status as `anthropicBeta`, `decisionTarget`, `rerankTarget`),
//   and every internal payload omits model selection so Gemini shares the exact
//   same upstream contract as all other protocols between edge URL parsing and
//   outbound URL formatting.
// - `response` declares each op's protocol response directly (stream, scalar,
//   or union).
export interface ProtocolOpMap {
  readonly openaiChatCompletions: {
    readonly request: { payload: OpenAIChatCompletionsPayloadEx };
    readonly response: Stream<OpenAIChatCompletionsStreamEventEx, OperationStreamError>;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly openaiResponses: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>;
    readonly error: OpenAIResponsesErrorBodyEx;
  };
  readonly openaiResponsesCompact: {
    readonly request: { payload: CanonicalOpenAIResponsesPayload };
    readonly response: OpenAIResponsesCompactionResultEx;
    readonly error: OpenAIResponsesErrorBodyEx;
  };
  readonly anthropicMessages: {
    readonly request: {
      payload: AnthropicMessagesPayloadEx;
      anthropicBeta: readonly string[];
    };
    readonly response: Stream<AnthropicMessagesStreamEventEx, OperationStreamError>;
    readonly error: AnthropicErrorBodyEx;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: {
      payload: AnthropicMessagesPayloadEx;
      anthropicBeta: readonly string[];
    };
    readonly response: AnthropicMessagesCountTokensResultEx;
    readonly error: AnthropicErrorBodyEx;
  };
  readonly geminiGenerateContent: {
    readonly request: { payload: GeminiGenerateContentPayloadEx };
    readonly response: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>;
    readonly error: GeminiGenerateContentErrorResponse;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: { payload: GeminiGenerateContentPayloadEx };
    readonly response: GeminiGenerateContentCountTokensResult;
    readonly error: GeminiGenerateContentErrorResponse;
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
  readonly openaiAudioTranscriptions: {
    readonly request: { payload: OpenAIAudioTranscriptionRequest };
    readonly response: Stream<OpenAIAudioTranscriptionStreamItem, OperationStreamError> | BufferedHttpBody;
    readonly error: OpenAIErrorBodyEx;
  };
  readonly rerank: {
    readonly request: {
      payload: CanonicalRerankRequest;
      rerankTarget: RerankTarget;
    };
    readonly response: CanonicalRerankResponse;
    readonly error: RerankErrorBody;
  };
  readonly decision: {
    readonly request: {
      payload: CanonicalDecisionRequest;
      decisionTarget: DecisionTarget;
    };
    readonly response: CanonicalDecisionResponse;
    readonly error: OpenAIErrorBodyEx | Record<string, unknown>;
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

export type ProtocolOpTargetNeeds<Op extends ProtocolOp> =
  Op extends 'decision'
    ? { readonly decisionTarget: RequiredSlot<DecisionTarget> }
    : Op extends 'rerank'
      ? { readonly rerankTarget: RequiredSlot<RerankTarget> }
      : Record<never, never>;

export const protocolOpTargetNeeds = <Op extends ProtocolOp>(
  op: Op,
): ProtocolOpTargetNeeds<Op> => (
  op === 'decision'
    ? { decisionTarget: required<DecisionTarget>() }
    : op === 'rerank'
      ? { rerankTarget: required<RerankTarget>() }
      : {}
) as ProtocolOpTargetNeeds<Op>;

export type ProtocolOpRequestNeeds<Op extends ProtocolOp> = {
  readonly upstream: RequiredSlot<UpstreamSnapshot>;
  readonly model: RequiredSlot<UpstreamModel>;
  readonly payload: RequiredSlot<ProtocolOpMap[Op]['request']['payload']>;
} & ProtocolOpTargetNeeds<Op>;

export const protocolOpRequestNeeds = <Op extends ProtocolOp>(
  op: Op,
): ProtocolOpRequestNeeds<Op> => ({
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModel>(),
  payload: required<ProtocolOpMap[Op]['request']['payload']>(),
  ...protocolOpTargetNeeds(op),
});

export type DecodeProtocolStepRequest<Op extends ProtocolOp> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
} & Readonly<PickTypedSpec<ProtocolOpTargetNeeds<Op>>>;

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
) => Result<ProtocolScalarResponse<Op>, ProtocolOperationError<Op>>;

export type ProtocolOpSpec<Op extends ProtocolOp> = {
  readonly slug: string;
  readonly decodeError?: (
    body: BufferedHttpBody,
  ) => DecodedProtocolError<ProtocolError<Op>> | null;
} & ([ProtocolStreamEvent<Op>] extends [never]
  ? { readonly decodeStream?: never }
  : { readonly decodeStream: DecodeProtocolStreamFn<Op> })
  & ([ProtocolScalarResponse<Op>] extends [never]
    ? { readonly decodeScalar?: never }
    : { readonly decodeScalar: DecodeProtocolScalarFn<Op> });

const decodeJsonObject = <T>(
  body: BufferedHttpBody,
  { head }: { readonly head: HttpResponseHead },
): Result<T, never> => ok(parseJsonObjectFromBufferedBody<T>(body, head));

const passthroughBufferedBody = (body: BufferedHttpBody): Result<BufferedHttpBody, never> => ok(body);

const badGatewayTextError = (
  head: HttpResponseHead,
  message: string,
): Result<never, OperationError<never>> => rawError(
  { status: 502, headers: head.headers },
  { kind: 'text', text: message },
);

const decodeDecisionScalar: DecodeProtocolScalarFn<'decision'> = (body, { req, head }) => {
  if (body.kind !== 'json' || !isJsonObject(body.value)) {
    return badGatewayTextError(
      head,
      body.kind !== 'json'
        ? 'Decision response body must be valid JSON'
        : 'Decision response body must be an object',
    );
  }
  try {
    const parsed = parseDecisionResponse(req.decisionTarget.protocol, body.value);
    if (parsed.usage.inputTokens !== undefined) {
      splitInclusiveInputTokens(
        parsed.usage.inputTokens,
        parsed.usage.cachedTokens,
        parsed.usage.cacheWriteTokens,
      );
    }
    return ok(parsed);
  } catch (error) {
    return badGatewayTextError(head, error instanceof Error ? error.message : String(error));
  }
};

const decodeRerankScalar: DecodeProtocolScalarFn<'rerank'> = (body, { req, head }) => {
  if (body.kind !== 'json') {
    return badGatewayTextError(head, 'Rerank response body must be valid JSON');
  }
  try {
    return ok(parseRerankResponse(req.rerankTarget.protocol, body.value));
  } catch (error) {
    return badGatewayTextError(head, error instanceof Error ? error.message : String(error));
  }
};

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
    decodeError: decodeOpenAIResponsesError,
  },
  anthropicMessages: {
    slug: 'anthropic-messages',
    decodeStream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
    decodeError: decodeAnthropicError,
  },
  anthropicMessagesCountTokens: {
    slug: 'anthropic-messages-count-tokens',
    decodeScalar: decodeJsonObject<AnthropicMessagesCountTokensResultEx>,
    decodeError: decodeAnthropicError,
  },
  geminiGenerateContent: {
    slug: 'gemini-generate-content',
    decodeStream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
    decodeError: decodeGeminiGenerateContentError,
  },
  geminiGenerateContentCountTokens: {
    slug: 'gemini-generate-content-count-tokens',
    decodeScalar: decodeJsonObject<GeminiGenerateContentCountTokensResult>,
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
    decodeScalar: decodeJsonObject<OpenAIEmbeddingsResultEx>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesGenerations: {
    slug: 'openai-images-generations',
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAIImagesResultEx>,
    decodeError: decodeOpenAIError,
  },
  openaiImagesEdits: {
    slug: 'openai-images-edits',
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    decodeScalar: decodeJsonObject<OpenAIImagesResultEx>,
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
