import { formatBufferedBodySnippet } from '../../http/body.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import {
  operationErrorFromTransportFailure,
  operationOk,
  protocolError,
  rawError,
  transportError,
} from '../error.ts';
import type { OutboundHttpFramedResponse } from '../http.ts';
import {
  PROTOCOL_OPS,
  type DecodeProtocolScalarFn,
  type DecodeProtocolStreamFn,
  type ProtocolOp,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolScalarResponse,
  type ProtocolStreamEvent,
} from '../ops.ts';
import type { ProtocolOperationResult } from '../space.ts';
import {
  createStream,
  defineStep,
  err,
  getHeader,
  required,
  type Result,
} from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';

export type DecodeProtocolResponseStageOptions<Op extends ProtocolOp> = {
  readonly name?: string;
} & ([ProtocolStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> })
  & ([ProtocolScalarResponse<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar?: DecodeProtocolScalarFn<Op> });

export const decodeFramedResponseOutcome = <Op extends ProtocolOp>(
  op: Op,
  framedResult: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
):
  | {
    readonly kind: 'ok';
    readonly head: HttpResponseHead;
    readonly body: Extract<OutboundHttpFramedResponse, { readonly kind: 'ok' }>['body'];
  }
  | { readonly kind: 'error'; readonly response: ProtocolOperationResult<Op> } => {
  if (!framedResult.ok) {
    return {
      kind: 'error',
      response: err(operationErrorFromTransportFailure(framedResult.error)),
    };
  }

  const framed = framedResult.value;
  if (framed.kind === 'body-error') {
    return {
      kind: 'error',
      response: err(operationErrorFromTransportFailure(framed.error, framed.head)),
    };
  }

  if (framed.kind === 'error-body') {
    const decoded = PROTOCOL_OPS[op].decodeError?.(framed.body) ?? null;
    return {
      kind: 'error',
      response: decoded === null
        ? rawError(framed.head, framed.body)
        : protocolError(framed.head.status, decoded.error, framed.head.headers),
    };
  }

  return { kind: 'ok', head: framed.head, body: framed.body };
};

export const createDecodeProtocolResponseStage = <Op extends Exclude<ProtocolOp, 'openaiResponses'>>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
) => {
  const spec = PROTOCOL_OPS[op];
  const stageName = options?.name ?? `upstream:${spec.slug}:decode-protocol-response`;
  const streamDecoder = (options?.stream ?? spec.decodeStream) as DecodeProtocolStreamFn<Op> | undefined;
  const scalarDecoder = (options?.scalar ?? spec.decodeScalar) as DecodeProtocolScalarFn<Op> | undefined;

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
      if (outcome.kind === 'error') {
        return {
          ...rest,
          response: outcome.response,
        };
      }

      const { head, body } = outcome;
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

        // Prepare the stream decoder eagerly before creating the stream so the
        // streaming closure captures only scalar decoder options and releases `req`.
        const decodeFrames = streamDecoder({ req, head });
        const sseStream = body.stream;
        const stream = createStream(scope, producer => (async function* () {
          const reader = producer.open(sseStream);
          try {
            for await (const item of decodeFrames(reader, producer.signal)) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })(), { moveResources: [sseStream] });

        return {
          ...rest,
          response: operationOk(head, stream as ProtocolResponse<Op>),
        };
      }

      if (
        body.kind === 'none'
        && isEventStreamMediaType(contentType ?? '')
        && streamDecoder !== undefined
      ) {
        return {
          ...rest,
          response: transportError(
            new UpstreamContractError(
              `Upstream returned ${head.status} text/event-stream with empty body`,
              { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
            ),
            head,
          ),
        };
      }

      if (scalarDecoder === undefined) {
        const snippet = formatBufferedBodySnippet(body);
        return {
          ...rest,
          response: transportError(
            new UpstreamContractError(
              `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream for streaming operation "${op}". Body: ${snippet}`,
              { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
            ),
            head,
          ),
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
