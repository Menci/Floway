import { decodeJsonObjectFromBufferedBody } from '../../http/body.ts';
import {
  readBoundedHttpResponseSnippet,
  readBufferedHttpResponseBody,
} from '../../http/read-response.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import {
  operationErrorFromTransportFailure,
  operationOk,
  transportError,
  type OperationError,
} from '../error.ts';
import type { OutboundHttpResponse } from '../http.ts';
import {
  decodeProtocolErrorBody,
  PROTOCOL_OPS,
  type DecodeProtocolRawStreamFn,
  type DecodeProtocolScalarFn,
  type DecodeProtocolStreamFn,
  type OpenAIResponsesAction,
  type OperationStreamError,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolStreamEvent,
} from '../ops.ts';
import type { ProtocolOperationResult, UpstreamServices } from '../space.ts';
import { unspillAllLazyText, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  err,
  getHeader,
  ok,
  required,
  service,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import {
  openaiResponsesCompactionToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

interface StreamDecodeStageOptions<Op extends Exclude<ProtocolOp, 'openaiResponses'>> {
  readonly stream?: DecodeProtocolStreamFn<Op>;
  readonly rawStream?: DecodeProtocolRawStreamFn<Op>;
}

export type DecodeProtocolResponseStageOptions<Op extends Exclude<ProtocolOp, 'openaiResponses'>> = {
  readonly name?: string;
} & ([ProtocolStreamEvent<Op>] extends [never]
  ? { readonly stream?: never; readonly rawStream?: never }
  : StreamDecodeStageOptions<Op>);

export type DecodeOpenAIResponsesCompactFn = (
  body: BufferedHttpBody,
  context: {
    readonly req: {
      readonly model: UpstreamModel;
      readonly payload: CanonicalOpenAIResponsesPayload;
    };
    readonly head: HttpResponseHead;
  },
) => Result<OpenAIResponsesCompactionResultEx, OperationError<never>>;

interface DecodeOpenAIResponsesStageOptions {
  readonly name?: string;
  readonly compact?: DecodeOpenAIResponsesCompactFn;
}

const emptyEventStreamContractError = (
  head: HttpResponseHead,
  contentType: string | null,
) =>
  transportError(
    new UpstreamContractError(
      `Upstream returned ${head.status} text/event-stream with empty body`,
      { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
    ),
    head,
  );

const unexpectedNonSseStreamContractError = (
  op: ProtocolOp,
  head: HttpResponseHead,
  snippet: string,
  contentType: string | null,
) =>
  transportError(
    new UpstreamContractError(
      `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream for streaming operation "${op}". Body: ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    ),
    head,
  );

const decodeSseByteStream = <Op extends ProtocolOp>(
  scope: Scope,
  body: Stream<Uint8Array, HttpTransportFailure>,
  streamDecoder: DecodeProtocolStreamFn<Op>,
  context: {
    readonly req: {
      readonly model: UpstreamModel;
      readonly payload: ProtocolOpMap[Op]['request']['payload'];
    };
    readonly head: HttpResponseHead;
  },
): ProtocolResponse<Op> => {
  // Prepare the stream decoder eagerly before creating the stream so the
  // streaming closure captures only scalar decoder options and releases `req`.
  const decodeFrames = streamDecoder(context);
  return createStream(scope, producer => (async function* () {
    const reader = producer.open(body);
    try {
      yield* decodeFrames(decodeSSEFrames(reader), producer.signal);
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] }) as ProtocolResponse<Op>;
};

const decodeNon2xxResponse = async <Op extends ProtocolOp>(
  op: Op,
  scope: Scope,
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
): Promise<Result<never, ProtocolOperationError<Op>>> => {
  const buffered = await readBufferedHttpResponseBody(scope, head, body);
  if (!buffered.ok) {
    return err(operationErrorFromTransportFailure(buffered.error, head));
  }
  return decodeProtocolErrorBody(op, head, buffered.value);
};

const decodeSseOnlyResponse = async <Op extends ProtocolOp>(
  op: Op,
  scope: Scope,
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
  contentType: string | null,
  streamDecoder: DecodeProtocolStreamFn<Op>,
  req: {
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap[Op]['request']['payload'];
  },
): Promise<ProtocolOperationResult<Op>> => {
  if (isEventStreamMediaType(contentType)) {
    if (body === null) {
      return emptyEventStreamContractError(head, contentType);
    }
    return operationOk(head, decodeSseByteStream(scope, body, streamDecoder, { req, head }));
  }

  const snippet = await readBoundedHttpResponseSnippet(scope, body);
  if (!snippet.ok) {
    return err(operationErrorFromTransportFailure(snippet.error, head));
  }
  return unexpectedNonSseStreamContractError(op, head, snippet.value, contentType);
};

export const createDecodeProtocolResponseStage = <Op extends Exclude<ProtocolOp, 'openaiResponses'>>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
) => {
  const spec = PROTOCOL_OPS[op];
  const stageName = options?.name ?? `upstream:${spec.slug}:decode-protocol-response`;
  const streamDecoder = (options?.stream ?? spec.decodeStream) as DecodeProtocolStreamFn<Op> | undefined;
  const rawStreamDecoder = (options?.rawStream ?? spec.decodeRawStream) as DecodeProtocolRawStreamFn<Op> | undefined;
  const scalarDecoder = spec.decodeScalar as DecodeProtocolScalarFn<Op> | undefined;

  return defineStep({
    name: stageName,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
    },
    response: {
      needs: {
        'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
      },
      consumes: ['outbound.http.response'],
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.response': rawResult, ...rest } = res;

      if (!rawResult.ok) {
        return {
          ...rest,
          response: err(operationErrorFromTransportFailure(rawResult.error)),
        };
      }

      const { head, body } = rawResult.value;
      const is2xx = head.status >= 200 && head.status < 300;
      if (!is2xx) {
        return {
          ...rest,
          response: await decodeNon2xxResponse(op, scope, head, body),
        };
      }

      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (isEventStreamMediaType(contentType)) {
        if (streamDecoder === undefined) {
          if (body !== null) scope.discard(body);
          return {
            ...rest,
            response: transportError(
              new UpstreamContractError(
                `Upstream returned ${head.status} text/event-stream for non-SSE operation "${op}"`,
                { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
              ),
              head,
            ),
          };
        }

        if (body === null) {
          return {
            ...rest,
            response: emptyEventStreamContractError(head, contentType),
          };
        }

        return {
          ...rest,
          response: operationOk(head, decodeSseByteStream(scope, body, streamDecoder, { req, head })),
        };
      }

      if (rawStreamDecoder !== undefined) {
        const decoded = await rawStreamDecoder({ scope, req, head, body });
        if (!decoded.ok) {
          return {
            ...rest,
            response: decoded,
          };
        }
        return {
          ...rest,
          response: operationOk(head, decoded.value),
        };
      }

      if (scalarDecoder === undefined) {
        const snippet = await readBoundedHttpResponseSnippet(scope, body);
        if (!snippet.ok) {
          return {
            ...rest,
            response: err(operationErrorFromTransportFailure(snippet.error, head)),
          };
        }
        return {
          ...rest,
          response: unexpectedNonSseStreamContractError(op, head, snippet.value, contentType),
        };
      }

      const buffered = await readBufferedHttpResponseBody(scope, head, body);
      if (!buffered.ok) {
        return {
          ...rest,
          response: err(operationErrorFromTransportFailure(buffered.error, head)),
        };
      }

      const decoded = scalarDecoder(buffered.value, { req, head });
      if (!decoded.ok) {
        return {
          ...rest,
          response: decoded,
        };
      }

      return {
        ...rest,
        response: operationOk(head, decoded.value as ProtocolResponse<Op>),
      };
    },
  });
};

const decodeDefaultCompactionResult = (
  body: BufferedHttpBody,
  head: HttpResponseHead,
): Result<OpenAIResponsesCompactionResultEx, ProtocolOperationError<'openaiResponses'>> => {
  const parsed = decodeJsonObjectFromBufferedBody<OpenAIResponsesCompactionResultEx>(body, head);
  return parsed.ok ? parsed : transportError(parsed.error, head);
};

// Decodes both OpenAI Responses upstream modes onto the single
// `Stream<OpenAIResponsesStreamEventEx, OperationStreamError>` currency:
// `generate` decodes 2xx SSE frames, while `compact` decodes a 2xx unary
// compaction JSON body and widens it into synthetic SSE events.
export const createDecodeOpenAIResponsesStage = (
  options?: DecodeOpenAIResponsesStageOptions,
) => {
  const stageName = options?.name ?? `upstream:${PROTOCOL_OPS.openaiResponses.slug}:decode-protocol-response`;
  const customCompactDecoder = options?.compact;

  return defineStep({
    name: stageName,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        action: required<OpenAIResponsesAction>(),
      },
    },
    response: {
      needs: {
        'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
      },
      consumes: ['outbound.http.response'],
      provides: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.response': rawResult, ...rest } = res;

      if (!rawResult.ok) {
        return {
          ...rest,
          response: err(operationErrorFromTransportFailure(rawResult.error)),
        };
      }

      const { head, body } = rawResult.value;
      const is2xx = head.status >= 200 && head.status < 300;
      if (!is2xx) {
        return {
          ...rest,
          response: await decodeNon2xxResponse('openaiResponses', scope, head, body),
        };
      }

      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (req.action === 'compact') {
        if (isEventStreamMediaType(contentType)) {
          if (body !== null) scope.discard(body);
          return {
            ...rest,
            response: transportError(
              new UpstreamContractError(
                `Upstream returned ${head.status} text/event-stream for OpenAI Responses compaction`,
                { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
              ),
              head,
            ),
          };
        }

        const buffered = await readBufferedHttpResponseBody(scope, head, body);
        if (!buffered.ok) {
          return {
            ...rest,
            response: err(operationErrorFromTransportFailure(buffered.error, head)),
          };
        }

        const decoded = customCompactDecoder !== undefined
          ? customCompactDecoder(buffered.value, {
              req: {
                model: req.model,
                payload: await unspillAllLazyText(req.payload, scope.services.fileStore),
              },
              head,
            })
          : decodeDefaultCompactionResult(buffered.value, head);
        if (!decoded.ok) {
          return {
            ...rest,
            response: decoded,
          };
        }

        const compaction = decoded.value;
        const stream = createStream(scope, producer =>
          (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
            for (const frame of openaiResponsesCompactionToEvents(compaction)) {
              if (producer.signal.aborted) return;
              yield ok(frame.event);
            }
          })());
        return {
          ...rest,
          response: operationOk(head, stream),
        };
      }

      return {
        ...rest,
        response: await decodeSseOnlyResponse(
          'openaiResponses',
          scope,
          head,
          body,
          contentType,
          PROTOCOL_OPS.openaiResponses.decodeStream,
          { model: req.model, payload: req.payload },
        ),
      };
    },
  });
};
