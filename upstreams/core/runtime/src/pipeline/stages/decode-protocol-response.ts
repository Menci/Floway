import {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
} from '../../http/body.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import {
  operationErrorFromTransportFailure,
  operationOk,
  protocolError,
  rawError,
  transportError,
  type OperationError,
} from '../error.ts';
import type { OutboundHttpFramedResponse } from '../http.ts';
import {
  PROTOCOL_OPS,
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
import type { OutboundWebSocketResponse } from '../websocket.ts';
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
} from '@floway-dev/pipeline';
import {
  isEventStreamMediaType,
  type BufferedHttpBody,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import {
  openaiResponsesCompactionToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

type OkFramedResponse = Extract<OutboundHttpFramedResponse, { readonly kind: 'ok' }>;

export type DecodeProtocolResponseStageOptions<Op extends Exclude<ProtocolOp, 'openaiResponses'>> = {
  readonly name?: string;
} & ([ProtocolStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> });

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

const decodeErrorBodyOutcome = <Op extends ProtocolOp>(
  op: Op,
  head: HttpResponseHead,
  body: BufferedHttpBody,
): Result<never, ProtocolOperationError<Op>> => {
  const decoded = PROTOCOL_OPS[op].decodeError?.(body) ?? null;
  return decoded === null
    ? rawError(head, body)
    : protocolError(head.status, decoded.error, head.headers);
};

const decodeFramedResponseOutcome = <Op extends ProtocolOp>(
  op: Op,
  framedResult: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
): Result<OkFramedResponse, ProtocolOperationError<Op>> => {
  if (!framedResult.ok) {
    return err(operationErrorFromTransportFailure(framedResult.error));
  }

  const framed = framedResult.value;
  if (framed.kind === 'body-error') {
    return err(operationErrorFromTransportFailure(framed.error, framed.head));
  }

  if (framed.kind === 'error-body') {
    return decodeErrorBodyOutcome(op, framed.head, framed.body);
  }

  return ok(framed);
};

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
  body: Exclude<OkFramedResponse['body'], { readonly kind: 'sse' }>,
  contentType: string | null,
) => {
  const snippet = formatBufferedBodySnippet(body);
  return transportError(
    new UpstreamContractError(
      `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream for streaming operation "${op}". Body: ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    ),
    head,
  );
};

const decodeFramedSseStream = <Op extends ProtocolOp>(
  scope: Parameters<typeof createStream>[0],
  sseStream: Extract<OkFramedResponse['body'], { readonly kind: 'sse' }>['stream'],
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
    const reader = producer.open(sseStream);
    try {
      yield* decodeFrames(reader, producer.signal);
    } finally {
      reader.discard();
    }
  })(), { moveResources: [sseStream] }) as ProtocolResponse<Op>;
};

const decodeStreamOnlyResponse = <Op extends ProtocolOp>(
  op: Op,
  scope: Parameters<typeof createStream>[0],
  head: HttpResponseHead,
  body: OkFramedResponse['body'],
  contentType: string | null,
  streamDecoder: DecodeProtocolStreamFn<Op>,
  req: {
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap[Op]['request']['payload'];
  },
): ProtocolOperationResult<Op> => {
  if (body.kind === 'sse') {
    return operationOk(head, decodeFramedSseStream(scope, body.stream, streamDecoder, { req, head }));
  }

  if (body.kind === 'none' && isEventStreamMediaType(contentType)) {
    return emptyEventStreamContractError(head, contentType);
  }

  return unexpectedNonSseStreamContractError(op, head, body, contentType);
};

export const createDecodeProtocolResponseStage = <Op extends Exclude<ProtocolOp, 'openaiResponses'>>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
) => {
  const spec = PROTOCOL_OPS[op];
  const stageName = options?.name ?? `upstream:${spec.slug}:decode-protocol-response`;
  const streamDecoder = (options?.stream ?? spec.decodeStream) as DecodeProtocolStreamFn<Op> | undefined;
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
        'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
      },
      consumes: ['outbound.http.framed'],
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.framed': framedResult, ...rest } = res;

      const outcome = decodeFramedResponseOutcome(op, framedResult);
      if (!outcome.ok) {
        return {
          ...rest,
          response: outcome,
        };
      }

      const { head, body } = outcome.value;
      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (body.kind === 'sse') {
        if (streamDecoder === undefined) {
          scope.discard(body.stream);
          return {
            ...rest,
            response: transportError(
              new UpstreamContractError(
                `Upstream returned ${head.status} text/event-stream for scalar operation "${op}"`,
                { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
              ),
              head,
            ),
          };
        }

        return {
          ...rest,
          response: operationOk(head, decodeFramedSseStream(scope, body.stream, streamDecoder, { req, head })),
        };
      }

      if (body.kind === 'none' && isEventStreamMediaType(contentType) && streamDecoder !== undefined) {
        return {
          ...rest,
          response: emptyEventStreamContractError(head, contentType),
        };
      }

      if (scalarDecoder === undefined) {
        return {
          ...rest,
          response: unexpectedNonSseStreamContractError(op, head, body, contentType),
        };
      }

      const decoded = scalarDecoder(body, { req, head });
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
        'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
      },
      consumes: ['outbound.http.framed'],
      provides: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.framed': framedResult, ...rest } = res;

      const outcome = decodeFramedResponseOutcome('openaiResponses', framedResult);
      if (!outcome.ok) {
        return {
          ...rest,
          response: outcome,
        };
      }

      const { head, body } = outcome.value;
      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (req.action === 'compact') {
        if (body.kind === 'sse') {
          scope.discard(body.stream);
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

        const decoded = customCompactDecoder !== undefined
          ? customCompactDecoder(body, {
              req: {
                model: req.model,
                payload: await unspillAllLazyText(req.payload, scope.services.fileStore),
              },
              head,
            })
          : decodeDefaultCompactionResult(body, head);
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
        response: decodeStreamOnlyResponse(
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

const textMessagesToSseFrames = async function* (
  reader: AsyncIterable<Result<string, HttpTransportFailure>>,
): AsyncGenerator<Result<SseReadableFrame, HttpTransportFailure>, void, void> {
  for await (const item of reader) {
    if (!item.ok) {
      yield item;
      return;
    }
    yield ok({ type: 'sse', data: item.value });
  }
};

// Decodes outbound OpenAI Responses WebSocket text frames directly onto
// `Stream<OpenAIResponsesStreamEventEx, OperationStreamError>` without
// intermediate SSE framing or UTF-8 re-encoding.
export const decodeOpenAIResponsesWebSocketStage = defineStep({
  name: `upstream:${PROTOCOL_OPS.openaiResponses.slug}:decode-ws-response`,
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      'outbound.ws.response': required<Result<OutboundWebSocketResponse, HttpTransportFailure>>(),
    },
    consumes: ['outbound.ws.response'],
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'outbound.ws.response': wsResult, ...rest } = res;

    if (!wsResult.ok) {
      return {
        ...rest,
        response: err(operationErrorFromTransportFailure(wsResult.error)),
      };
    }

    const wsResponse = wsResult.value;
    if (wsResponse.kind === 'error-body') {
      return {
        ...rest,
        response: decodeErrorBodyOutcome('openaiResponses', wsResponse.head, wsResponse.body),
      };
    }

    const { head, messages } = wsResponse;
    // Prepare the stream decoder eagerly before creating the stream so the
    // streaming closure captures only scalar decoder options and releases `req`.
    const decodeFrames = PROTOCOL_OPS.openaiResponses.decodeStream({
      req: { model: req.model, payload: req.payload },
      head,
    });
    const stream = createStream(scope, producer => (async function* () {
      const reader = producer.open(messages);
      try {
        yield* decodeFrames(textMessagesToSseFrames(reader), producer.signal);
      } finally {
        reader.discard();
      }
    })(), { moveResources: [messages] });

    return {
      ...rest,
      response: operationOk(head, stream),
    };
  },
});
