import {
  formatBufferedBodySnippet,
  parseJsonObjectFromBufferedBody,
} from '../../http/body.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import {
  operationErrorFromTransportFailure,
  type OperationError,
} from '../error.ts';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamProtocolError,
  type UpstreamProtocolResponse,
  type UpstreamResult,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '../ops.ts';
import type {
  UpstreamOpBaseRequest,
  UpstreamResponse,
  UpstreamServices,
} from '../space.ts';
import {
  defineSpace,
  err,
  getHeader,
  ok,
  optional,
  required,
  transformStream,
  type Result,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesStream,
  isAnthropicErrorBody,
} from '@floway-dev/protocols/anthropic-messages';
import {
  isEventStreamMediaType,
  isOpenAIErrorBody,
  type BufferedHttpBody,
  type OpenAIErrorBody,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import {
  decodeGeminiGenerateContentStream,
  googleRpcHttpStatusCode,
  unwrapGeminiGenerateContentErrorResponse,
} from '@floway-dev/protocols/gemini-generate-content';
import { decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import {
  decodeOpenAICompletionsStream,
  type OpenAICompletionsResult,
} from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import {
  decodeOpenAIResponsesStream,
  isOpenAIResponsesErrorBody,
  type OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';

export interface DecodeProtocolStreamContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamOpBaseRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
  readonly signal: AbortSignal;
}

export interface DecodeProtocolScalarContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamOpBaseRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
}

export type DecodeProtocolStreamFn<Op extends UpstreamOp> = (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportFailure>>,
  context: DecodeProtocolStreamContext<Op>,
) => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>;

export type DecodeProtocolScalarFn<Op extends UpstreamOp> = (
  body: BufferedHttpBody,
  context: DecodeProtocolScalarContext<Op>,
) => UpstreamResult<Op>;

export type DecodeProtocolResponseStageOptions<Op extends UpstreamOp> = {
  readonly name?: string;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> })
  & ([UpstreamResult<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar?: DecodeProtocolScalarFn<Op> });

interface DecodedErrorOutcome<TProtocolError = unknown> {
  readonly head: HttpResponseHead;
  readonly error: OperationError<TProtocolError>;
}

interface OpProtocolSpec<Op extends UpstreamOp> {
  readonly decodeStream?: DecodeProtocolStreamFn<Op>;
  readonly wrapStream?: (
    stream: Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>,
  ) => UpstreamProtocolResponse<Op>;
  readonly decodeScalar?: DecodeProtocolScalarFn<Op>;
  readonly decodeError: (body: BufferedHttpBody, head: HttpResponseHead) => DecodedErrorOutcome<UpstreamProtocolError<Op>>;
}

const identityStream = <T>(stream: T): T => stream;

const decodeOpenAIError = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): DecodedErrorOutcome<OpenAIErrorBody> => (
  body.kind === 'json' && isOpenAIErrorBody(body.value)
    ? { head, error: { kind: 'protocol', error: body.value } }
    : { head, error: { kind: 'raw', body } }
);

const decodeOpenAIResponsesError = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): DecodedErrorOutcome<UpstreamProtocolError<'openaiResponses'>> => (
  body.kind === 'json' && isOpenAIResponsesErrorBody(body.value)
    ? { head, error: { kind: 'protocol', error: body.value } }
    : { head, error: { kind: 'raw', body } }
);

const decodeAnthropicError = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): DecodedErrorOutcome<UpstreamProtocolError<'anthropicMessages'>> => (
  body.kind === 'json' && isAnthropicErrorBody(body.value)
    ? { head, error: { kind: 'protocol', error: body.value } }
    : { head, error: { kind: 'raw', body } }
);

const decodeGeminiError = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): DecodedErrorOutcome<UpstreamProtocolError<'geminiGenerateContent'>> => {
  if (body.kind === 'json') {
    const unwrapped = unwrapGeminiGenerateContentErrorResponse(body.value);
    if (unwrapped !== undefined) {
      const status = googleRpcHttpStatusCode(unwrapped.error.code);
      return {
        head: status === head.status ? head : { status, headers: head.headers },
        error: { kind: 'protocol', error: unwrapped },
      };
    }
  }
  return { head, error: { kind: 'raw', body } };
};

const decodeRawError = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): DecodedErrorOutcome<never> => ({
  head,
  error: { kind: 'raw', body },
});

type OpProtocolSpecMap = {
  readonly [Op in UpstreamOp]: OpProtocolSpec<Op>;
};

const OP_PROTOCOL_SPECS: OpProtocolSpecMap = Object.freeze({
  openaiChatCompletions: {
    decodeStream: (frames, { req, signal }) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: req.payload.n ?? 1,
    }),
    wrapStream: identityStream,
    decodeError: decodeOpenAIError,
  },
  openaiResponses: {
    decodeStream: (frames, { signal }) => decodeOpenAIResponsesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeError: decodeOpenAIResponsesError,
  },
  openaiResponsesCompact: {
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<OpenAIResponsesCompactionResultEx>(body, head),
    decodeError: decodeOpenAIError,
  },
  anthropicMessages: {
    decodeStream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeError: decodeAnthropicError,
  },
  anthropicMessagesCountTokens: {
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<Record<string, unknown>>(body, head),
    decodeError: decodeAnthropicError,
  },
  geminiGenerateContent: {
    decodeStream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
    wrapStream: identityStream,
    decodeError: decodeGeminiError,
  },
  geminiGenerateContentCountTokens: {
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<Record<string, unknown>>(body, head),
    decodeError: decodeGeminiError,
  },
  openaiCompletions: {
    decodeStream: (frames, { signal }) => decodeOpenAICompletionsStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<OpenAICompletionsResult>(body, head),
    decodeError: decodeOpenAIError,
  },
  openaiEmbeddings: {
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<Record<string, unknown>>(body, head),
    decodeError: decodeOpenAIError,
  },
  openaiImagesGenerations: {
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<Record<string, unknown>>(body, head),
    decodeError: decodeOpenAIError,
  },
  openaiImagesEdits: {
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (body, { head }) => parseJsonObjectFromBufferedBody<Record<string, unknown>>(body, head),
    decodeError: decodeOpenAIError,
  },
  openaiAudioTranscriptions: {
    decodeStream: (frames, { signal }) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: body => body,
    decodeError: decodeOpenAIError,
  },
  rerank: {
    decodeScalar: body => body,
    decodeError: decodeRawError,
  },
  decision: {
    decodeScalar: body => body,
    decodeError: decodeRawError,
  },
  alphaSearch: {
    decodeScalar: body => body,
    decodeError: decodeOpenAIError,
  },
});

export const createDecodeProtocolResponseStage = <Op extends UpstreamOp>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = defineSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>();
  const spec: OpProtocolSpec<Op> = OP_PROTOCOL_SPECS[op];
  const stageName = options?.name ?? `upstream:${UPSTREAM_OP_SLUG[op]}:decode-protocol-response`;
  const streamDecoder: DecodeProtocolStreamFn<Op> | undefined = options?.stream ?? spec.decodeStream;
  const scalarDecoder: DecodeProtocolScalarFn<Op> | undefined = options?.scalar ?? spec.decodeScalar;

  return space.stage.step({
    name: stageName,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
      },
    },
    response: {
      needs: {
        'outbound.http.head': required,
        'outbound.http.body': optional,
      },
      consumes: ['outbound.http.body'],
      provides: {
        'outbound.http.head': required,
        response: required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.body': bodyResult, 'outbound.http.head': headResult, ...rest } = res;

      if (!headResult.ok) {
        return {
          ...rest,
          'outbound.http.head': headResult,
          response: err(operationErrorFromTransportFailure(headResult.error)),
        };
      }

      const head = headResult.value;
      if (bodyResult === undefined) {
        throw new Error(`Invariant broken: outbound.http.body is missing for HTTP ${head.status} response`);
      }

      if (!bodyResult.ok) {
        return {
          ...rest,
          'outbound.http.head': headResult,
          response: err(operationErrorFromTransportFailure(bodyResult.error)),
        };
      }

      const body = bodyResult.value;
      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (head.status < 200 || head.status >= 300) {
        if (body.kind === 'sse') {
          scope.open(body.stream).discard();
          throw new Error(`Invariant broken: non-2xx HTTP ${head.status} response must not carry an SSE stream`);
        }
        const decoded = spec.decodeError(body, head);
        return {
          ...rest,
          'outbound.http.head': ok(decoded.head),
          response: err(decoded.error),
        };
      }

      if (body.kind === 'sse') {
        if (streamDecoder === undefined || spec.wrapStream === undefined) {
          scope.open(body.stream).discard();
          throw new UpstreamContractError(
            `Upstream returned ${head.status} text/event-stream for non-streaming operation`,
            { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
          );
        }

        const stream = transformStream(scope, body.stream, (reader, producer) => (async function* () {
          try {
            for await (const item of streamDecoder(reader, { req, head, signal: producer.signal })) {
              if (producer.disposeSignal.aborted) return;
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })());

        return {
          ...rest,
          'outbound.http.head': headResult,
          response: ok(spec.wrapStream(stream)),
        };
      }

      if (
        body.kind === 'none'
        && isEventStreamMediaType(contentType ?? '')
        && streamDecoder !== undefined
      ) {
        return {
          ...rest,
          'outbound.http.head': headResult,
          response: err({
            kind: 'transport',
            error: new UpstreamContractError(
              `Upstream returned ${head.status} text/event-stream with empty body`,
              { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
            ),
          }),
        };
      }

      if (scalarDecoder === undefined) {
        const snippet = formatBufferedBodySnippet(body);
        throw new UpstreamContractError(
          `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream. Body: ${snippet}`,
          { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
        );
      }

      const value = scalarDecoder(body, { req, head });
      return {
        ...rest,
        'outbound.http.head': headResult,
        response: ok(value),
      };
    },
  });
};
