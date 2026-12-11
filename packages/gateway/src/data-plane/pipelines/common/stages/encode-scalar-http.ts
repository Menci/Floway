import { filterResponseHeaders, renderOperationErrorResponse } from '../lib/errors.ts';
import {
  inboundHttpResponseValue,
  jsonResponseHeaders,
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
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  OperationError,
  OperationOk,
  OperationStreamError,
  ProtocolOp,
  ProtocolOperationResult,
  ProtocolScalarResponse,
  ProtocolStreamEvent,
} from '@floway-dev/upstream';

interface EncodedScalarHttpResponse {
  readonly headers: HttpHeaders;
  readonly body: BufferedHttpBody;
}

export const jsonScalarEncoder = (
  value: unknown,
  head: HttpResponseHead,
): EncodedScalarHttpResponse => ({
  headers: jsonResponseHeaders(head),
  body: { kind: 'json', value },
});

export const bufferedScalarEncoder = (
  value: BufferedHttpBody,
  head: HttpResponseHead,
): EncodedScalarHttpResponse => ({
  headers: value.kind === 'json'
    ? jsonResponseHeaders(head)
    : filterResponseHeaders(head.headers),
  body: value,
});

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
      return {
        ...rest,
        'inbound.http.response': renderOperationErrorResponse(response.error, {
          wrapNonJson: wrapNonJsonApiError,
        }),
      };
    }

    const { head: upstreamHead, body } = response.value;
    const scalar = bufferedScalarEncoder(body, upstreamHead);
    return {
      ...rest,
      'inbound.http.response': {
        head: {
          status: upstreamHead.status,
          headers: scalar.headers,
        },
        body: scalar.body,
      },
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
        return {
          ...rest,
          'inbound.http.response': renderOperationErrorResponse(response.error, { wrapNonJson }),
        };
      }

      const { head: upstreamHead, body } = response.value;
      if (isStream(body)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      const scalar = jsonScalarEncoder(body, upstreamHead);
      return {
        ...rest,
        'inbound.http.response': {
          head: {
            status: upstreamHead.status,
            headers: scalar.headers,
          },
          body: scalar.body,
        },
      };
    },
  });
};

type StreamOrScalarOp = {
  [Op in ProtocolOp]: [ProtocolStreamEvent<Op>] extends [never]
    ? never
    : [ProtocolScalarResponse<Op>] extends [never]
        ? never
        : Op;
}[ProtocolOp];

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
      value: ProtocolScalarResponse<Op>,
      head: HttpResponseHead,
    ) => EncodedScalarHttpResponse;
    readonly createSseHandlers: (
      request: PickTypedSpec<ExtraNeeds>,
      producer: StageScope<GatewayServices>,
    ) => SseStreamHandlers<ProtocolStreamEvent<Op>>;
  },
) => {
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
        return {
          ...rest,
          'inbound.http.response': renderOperationErrorResponse(response.error, { wrapNonJson }),
        };
      }

      const { head: upstreamHead, body } = response.value;
      if (!isStream(body)) {
        const scalar = options.encodeScalar(body as ProtocolScalarResponse<Op>, upstreamHead);
        return {
          ...rest,
          'inbound.http.response': {
            head: {
              status: upstreamHead.status,
              headers: scalar.headers,
            },
            body: scalar.body,
          },
        };
      }

      const sseStream = wrapSseStream(
        scope,
        body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>,
        producer => options.createSseHandlers(extraInput as PickTypedSpec<ExtraNeeds>, producer),
      );

      // Server-Sent Events clients accept only HTTP 200 for `text/event-stream`.
      // https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          {
            status: 200,
            headers: sseResponseHeaders(upstreamHead),
          },
          { kind: 'sse', stream: sseStream },
        ),
      };
    },
  });
};
