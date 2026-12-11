import { formatBufferedBodySnippet } from '../../http/body.ts';
import {
  UpstreamContractError,
  type HttpTransportFailure,
} from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
import {
  operationErrorFromTransportFailure,
  operationOk,
} from '../error.ts';
import type { OutboundHttpFramedResponse } from '../http.ts';
import {
  PROTOCOL_OPS,
  type DecodeProtocolScalarFn,
  type DecodeProtocolStepRequest,
  type DecodeProtocolStreamFn,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type ProtocolOpSpec,
  type ProtocolResponse,
  type ProtocolScalarResponse,
  type ProtocolStreamEvent,
} from '../ops.ts';
import type { ProtocolOperationResult } from '../space.ts';
import {
  defineStep,
  err,
  getHeader,
  required,
  transformStream,
  type RequiredSlot,
  type Result,
} from '@floway-dev/pipeline';
import {
  isEventStreamMediaType,
  type DecisionTarget,
  type RerankTarget,
} from '@floway-dev/protocols/common';

export type DecodeProtocolResponseStageOptions<Op extends ProtocolOp> = {
  readonly name?: string;
} & ([ProtocolStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> })
  & ([ProtocolScalarResponse<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar?: DecodeProtocolScalarFn<Op> });

type DecodeProtocolRequestNeeds<Op extends ProtocolOp> = {
  readonly upstream: RequiredSlot<UpstreamSnapshot>;
  readonly model: RequiredSlot<UpstreamModel>;
  readonly payload: RequiredSlot<ProtocolOpMap[Op]['request']['payload']>;
} & (Op extends 'decision'
  ? { readonly decisionTarget: RequiredSlot<DecisionTarget> }
  : Op extends 'rerank'
    ? { readonly rerankTarget: RequiredSlot<RerankTarget> }
    : Record<never, never>);

const buildDecodeRequestNeeds = <Op extends ProtocolOp>(op: Op): DecodeProtocolRequestNeeds<Op> => ({
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModel>(),
  payload: required<ProtocolOpMap[Op]['request']['payload']>(),
  ...(op === 'decision' ? { decisionTarget: required<DecisionTarget>() } : {}),
  ...(op === 'rerank' ? { rerankTarget: required<RerankTarget>() } : {}),
}) as DecodeProtocolRequestNeeds<Op>;

export const createDecodeProtocolResponseStage = <Op extends ProtocolOp>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
) => {
  const spec = PROTOCOL_OPS[op] as ProtocolOpSpec<Op>;
  const stageName = options?.name ?? `upstream:${spec.slug}:decode-protocol-response`;
  const streamDecoder = (options?.stream ?? spec.decodeStream) as DecodeProtocolStreamFn<Op> | undefined;
  const scalarDecoder = (options?.scalar ?? spec.decodeScalar) as DecodeProtocolScalarFn<Op> | undefined;

  return defineStep({
    name: stageName,
    request: {
      needs: buildDecodeRequestNeeds(op),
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
      const res = await scope.next(req as Parameters<typeof scope.next>[0]);
      const { 'outbound.http.framed': framedResult, ...rest } = res;

      if (!framedResult.ok) {
        return {
          ...rest,
          response: err<ProtocolOperationError<Op>>(operationErrorFromTransportFailure(framedResult.error)),
        };
      }

      const framed = framedResult.value;
      if (framed.kind === 'body-error') {
        return {
          ...rest,
          response: err<ProtocolOperationError<Op>>(operationErrorFromTransportFailure(framed.error, framed.head)),
        };
      }

      if (framed.kind === 'error-body') {
        const decoded = spec.decodeError?.(framed.body) ?? null;
        if (decoded === null) {
          return {
            ...rest,
            response: err<ProtocolOperationError<Op>>({ kind: 'raw', head: framed.head, body: framed.body }),
          };
        }
        const effectiveHead = decoded.httpStatus !== undefined && decoded.httpStatus !== framed.head.status
          ? { status: decoded.httpStatus, headers: framed.head.headers }
          : framed.head;
        return {
          ...rest,
          response: err<ProtocolOperationError<Op>>({ kind: 'protocol', head: effectiveHead, error: decoded.error }),
        };
      }

      const { head, body } = framed;
      const contentType = getHeader(head.headers, 'content-type') ?? null;
      const stepReq = req as unknown as DecodeProtocolStepRequest<Op>;

      if (body.kind === 'sse') {
        if (streamDecoder === undefined) {
          scope.open(body.stream).discard();
          throw new UpstreamContractError(
            `Upstream returned ${head.status} text/event-stream for non-streaming operation`,
            { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
          );
        }

        const stream = transformStream(scope, body.stream, (reader, producer) => (async function* () {
          try {
            for await (const item of streamDecoder(reader, { req: stepReq, head, signal: producer.signal })) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })());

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
          response: err<ProtocolOperationError<Op>>({
            kind: 'transport',
            head,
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

      const decoded = scalarDecoder(body, { req: stepReq, head });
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
