import { formatBufferedBodySnippet } from '../../http/body.ts';
import { UpstreamContractError } from '../../http/types.ts';
import { operationErrorFromTransportFailure } from '../error.ts';
import {
  UPSTREAM_OPS,
  type DecodeProtocolScalarFn,
  type DecodeProtocolStepRequest,
  type DecodeProtocolStreamFn,
  type UpstreamOp,
  type UpstreamOpSpec,
  type UpstreamProtocolResponse,
  type UpstreamResult,
  type UpstreamStreamEvent,
} from '../ops.ts';
import type { UpstreamResponse, UpstreamServices } from '../space.ts';
import {
  carryResources,
  defineSpace,
  err,
  getHeader,
  ok,
  optional,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';

export type DecodeProtocolResponseStageOptions<Op extends UpstreamOp> = {
  readonly name?: string;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> })
  & ([UpstreamResult<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar?: DecodeProtocolScalarFn<Op> });

export const createDecodeProtocolResponseStage = <Op extends UpstreamOp>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
): Step<DecodeProtocolStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = defineSpace<DecodeProtocolStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>();
  const spec: UpstreamOpSpec<Op> = UPSTREAM_OPS[op];
  const stageName = options?.name ?? `upstream:${spec.slug}:decode-protocol-response`;
  const streamDecoder = options?.stream ?? spec.decodeStream;
  const scalarDecoder = options?.scalar ?? spec.decodeScalar;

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
        const decoded = spec.decodeError?.(body) ?? null;
        if (decoded === null) {
          return {
            ...rest,
            'outbound.http.head': headResult,
            response: err({ kind: 'raw', body }),
          };
        }
        const effectiveHead = decoded.httpStatus !== undefined && decoded.httpStatus !== head.status
          ? { status: decoded.httpStatus, headers: head.headers }
          : head;
        return {
          ...rest,
          'outbound.http.head': ok(effectiveHead),
          response: err({ kind: 'protocol', error: decoded.error }),
        };
      }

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
            for await (const item of streamDecoder(reader, { req, head, signal: producer.signal })) {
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
          response: carryResources(ok(stream as UpstreamProtocolResponse<Op>), stream),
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
