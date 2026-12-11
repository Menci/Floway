import { filterResponseHeaders, renderOperationErrorResponse } from '../lib/errors.ts';
import {
  inboundHttpResponseValue,
  jsonHttpBody,
  jsonResponseHeaders,
  sseHttpBody,
  sseResponseHeaders,
  wrapNonJsonApiError,
} from '../lib/http-response.ts';
import {
  wrapSseStream,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type { GatewayServices, InboundHttpResponseValue } from '../space.ts';
import {
  defineStep,
  isStream,
  required,
  service,
  type HttpHeaders,
  type PickTypedSpec,
  type Result,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  HttpResponseBody,
  HttpResponseHead,
  OperationError,
  OperationOk,
  OperationStreamError,
  ProtocolOp,
  ProtocolOperationResult,
  ProtocolResponse,
} from '@floway-dev/upstream';

const ENCODE_BUFFERED_HTTP_STAGE_NAME = 'gateway:encode-buffered-http';

export const encodeBufferedHttpStage = defineStep({
  name: ENCODE_BUFFERED_HTTP_STAGE_NAME,
  response: {
    needs: {
      response: required<Result<OperationOk<BufferedHttpBody>, OperationError<unknown>>>(),
    },
    consumes: ['response'],
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, ...rest } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(response.error, {
        wrapNonJson: wrapNonJsonApiError,
      });
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(rendered.head, rendered.body),
      };
    }

    const { head: upstreamHead, value: body } = response.value;
    return {
      ...rest,
      'inbound.http.response': inboundHttpResponseValue(
        {
          status: upstreamHead.status,
          headers: body.kind === 'json'
            ? jsonResponseHeaders(upstreamHead)
            : filterResponseHeaders(upstreamHead.headers),
        },
        body,
      ),
    };
  },
});

export const createEncodeJsonHttpStage = (options?: {
  readonly name?: string;
  readonly wrapNonJson?: (text: string, status: number) => unknown;
}) => {
  const stageName = options?.name ?? 'gateway:encode-json-http';
  const wrapNonJson = options?.wrapNonJson ?? wrapNonJsonApiError;

  return defineStep({
    name: stageName,
    response: {
      needs: {
        response: required<Result<OperationOk<unknown>, OperationError<unknown>>>(),
      },
      consumes: ['response'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.response': inboundHttpResponseValue(rendered.head, rendered.body),
        };
      }

      const { head: upstreamHead, value } = response.value;
      if (isStream(value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          {
            status: upstreamHead.status,
            headers: jsonResponseHeaders(upstreamHead),
          },
          jsonHttpBody(value),
        ),
      };
    },
  });
};

export interface EncodedScalarHttpResponse {
  readonly headers: HttpHeaders;
  readonly body: HttpResponseBody<SseWritableFrame, AbortedFailure>;
}

export const jsonScalarEncoder = (
  value: unknown,
  head: HttpResponseHead,
): EncodedScalarHttpResponse => ({
  headers: jsonResponseHeaders(head),
  body: jsonHttpBody(value),
});

export const bufferedScalarEncoder = (
  value: BufferedHttpBody,
  head: HttpResponseHead,
): EncodedScalarHttpResponse => ({
  headers: filterResponseHeaders(head.headers),
  body: value,
});

type StreamOrScalarOp = {
  [K in ProtocolOp]: Extract<ProtocolResponse<K>, Stream<any, OperationStreamError>> extends never
    ? never
    : Exclude<ProtocolResponse<K>, Stream<any, OperationStreamError>> extends never
      ? never
      : K;
}[ProtocolOp];

type StreamItemOf<T> = Extract<T, Stream<any, OperationStreamError>> extends Stream<infer TItem, OperationStreamError>
  ? TItem
  : never;

type ScalarOf<T> = Exclude<T, Stream<any, OperationStreamError>>;

export const createEncodeStreamOrScalarHttpStage = <
  Op extends StreamOrScalarOp,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  _op: Op,
  options: {
    readonly name: string;
    readonly needs?: ExtraNeeds;
    readonly consumes?: ExtraConsumes;
    readonly wrapNonJson?: (text: string, status: number) => unknown;
    readonly encodeScalar: (
      value: ScalarOf<ProtocolResponse<Op>>,
      head: HttpResponseHead,
    ) => EncodedScalarHttpResponse;
    readonly createSseHandlers: (
      request: PickTypedSpec<ExtraNeeds>,
      producer: StageScope<GatewayServices>,
    ) => SseStreamHandlers<StreamItemOf<ProtocolResponse<Op>>>;
  },
) => {
  type TEvent = StreamItemOf<ProtocolResponse<Op>>;
  type TScalar = ScalarOf<ProtocolResponse<Op>>;
  const wrapNonJson = options.wrapNonJson ?? wrapNonJsonApiError;
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const needs = (options.needs ?? {}) as ExtraNeeds;
  const consumes = (options.consumes ?? []) as ExtraConsumes;

  return defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: {
      needs,
      consumes,
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      consumes: ['response'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    execute: async (req, scope) => {
      const reqRecord = req as Record<string, unknown>;
      const extraInput: Record<string, unknown> = {};
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          extraInput[key] = reqRecord[key];
        }
      }

      const nextReq: Record<string, unknown> = { ...reqRecord };
      for (const key of consumes) {
        delete nextReq[key];
      }

      const res = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      const { response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.response': inboundHttpResponseValue(rendered.head, rendered.body),
        };
      }

      const { head: upstreamHead, value } = response.value;
      if (!isStream(value)) {
        const scalar = options.encodeScalar(value as TScalar, upstreamHead);
        return {
          ...rest,
          'inbound.http.response': inboundHttpResponseValue(
            {
              status: upstreamHead.status,
              headers: scalar.headers,
            },
            scalar.body,
          ),
        };
      }

      const sseStream = wrapSseStream(scope, value as Stream<TEvent, OperationStreamError>, producer =>
        options.createSseHandlers(extraInput as PickTypedSpec<ExtraNeeds>, producer));

      // Server-Sent Events clients accept only HTTP 200 for `text/event-stream`.
      // https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          {
            status: 200,
            headers: sseResponseHeaders(upstreamHead),
          },
          sseHttpBody(sseStream),
        ),
      };
    },
  });
};
