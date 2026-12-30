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
  transportError,
  type OperationError,
} from '../error.ts';
import type { OutboundHttpFramedResponse } from '../http.ts';
import {
  decodeProtocolErrorBody,
  PROTOCOL_OPS,
  type DecodeProtocolScalarContext,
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
  type Stream,
} from '@floway-dev/pipeline';
import { isEventStreamMediaType, type BufferedHttpBody } from '@floway-dev/protocols/common';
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
    return decodeProtocolErrorBody(op, framed.head, framed.body);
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
  body: BufferedHttpBody,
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

const unexpectedBytesStreamError = (op: ProtocolOp): Error =>
  new Error(`Received bytes-stream response for operation "${op}", which does not support byte-stream decoding`);

const decodeFramedStream = <Op extends ProtocolOp, TInput>(
  scope: Parameters<typeof createStream>[0],
  sourceStream: Stream<TInput, HttpTransportFailure>,
  decoder: DecodeProtocolStreamFn<Op, TInput>,
  context: DecodeProtocolScalarContext<Op>,
): ProtocolResponse<Op> => {
  // Prepare the stream decoder eagerly before creating the stream so the
  // streaming closure captures only scalar decoder options and releases `req`.
  const decodeItems = decoder(context);
  return createStream(scope, producer => (async function* () {
    const reader = producer.open(sourceStream);
    try {
      yield* decodeItems(reader, producer.signal);
    } finally {
      reader.discard();
    }
  })(), { moveResources: [sourceStream] }) as ProtocolResponse<Op>;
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
    return operationOk(head, decodeFramedStream(scope, body.stream, streamDecoder, { req, head }));
  }

  if (body.kind === 'bytes-stream') {
    throw unexpectedBytesStreamError(op);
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
  const bytesStreamDecoder = spec.decodeBytesStream as DecodeProtocolStreamFn<Op, Uint8Array> | undefined;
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
          response: operationOk(head, decodeFramedStream(scope, body.stream, streamDecoder, { req, head })),
        };
      }

      if (body.kind === 'bytes-stream') {
        if (bytesStreamDecoder === undefined) {
          throw unexpectedBytesStreamError(op);
        }

        return {
          ...rest,
          response: operationOk(head, decodeFramedStream(scope, body.stream, bytesStreamDecoder, { req, head })),
        };
      }

      if (body.kind === 'none' && isEventStreamMediaType(contentType) && streamDecoder !== undefined) {
        return {
          ...rest,
          response: emptyEventStreamContractError(head, contentType),
        };
      }

      if (body.kind === 'none' && bytesStreamDecoder !== undefined) {
        const emptyStream = createStream(scope, () => (async function* () {})()) as ProtocolResponse<Op>;
        return {
          ...rest,
          response: operationOk(head, emptyStream),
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

        if (body.kind === 'bytes-stream') {
          throw unexpectedBytesStreamError('openaiResponses');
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
