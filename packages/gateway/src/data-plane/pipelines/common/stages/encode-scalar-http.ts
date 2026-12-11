import { filterResponseHeaders, renderOperationErrorResponse } from '../lib/errors.ts';
import {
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
import type { GatewayServices } from '../space.ts';
import {
  defineStep,
  isStream,
  required,
  service,
  type HttpHeaders,
  type OptionalSlot,
  type RequiredSlot,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
  OperationStreamError,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

const ENCODE_BUFFERED_HTTP_STAGE_NAME = 'gateway:encode-buffered-http';

export const encodeBufferedHttpStage = defineStep({
  name: ENCODE_BUFFERED_HTTP_STAGE_NAME,
  response: {
    needs: {
      response: required<Result<BufferedHttpBody, OperationError<unknown>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, 'outbound.http.head': headResult, ...rest } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(headResult, response.error, {
        wrapNonJson: wrapNonJsonApiError,
      });
      return {
        ...rest,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error(`${ENCODE_BUFFERED_HTTP_STAGE_NAME}: successful response arrived without outbound.http.head`);
    }

    const upstreamHead = headResult.value;
    const body = response.value;
    return {
      ...rest,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: body.kind === 'json'
          ? jsonResponseHeaders(upstreamHead)
          : filterResponseHeaders(upstreamHead.headers),
      },
      'inbound.http.body': body,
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
        response: required<Result<unknown, OperationError<unknown>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      },
      consumes: ['response', 'outbound.http.head'],
      provides: {
        'inbound.http.head': required<HttpResponseHead>(),
        'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, 'outbound.http.head': headResult, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(headResult, response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`${stageName}: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const value = response.value;
      if (isStream(value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      return {
        ...rest,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(value),
      };
    },
  });
};

type ExtraRequestSlot = RequiredSlot<any> | OptionalSlot<any>;
type ExtraRequestNeeds = { readonly [K: string]: ExtraRequestSlot };

type ExtraSlotValue<Slot> =
  Slot extends RequiredSlot<infer T>
    ? T
    : Slot extends OptionalSlot<infer T>
      ? T
      : never;

type PickExtraRequest<Extra extends ExtraRequestNeeds> = {
  readonly [K in keyof Extra as Extra[K] extends RequiredSlot<any> ? K : never]: ExtraSlotValue<Extra[K]>;
} & {
  readonly [K in keyof Extra as Extra[K] extends OptionalSlot<any> ? K : never]?: ExtraSlotValue<Extra[K]>;
};

export interface EncodedScalarHttpResponse {
  readonly headers: HttpHeaders;
  readonly body: HttpResponseBody<SseWritableFrame>;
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
  const ExtraNeeds extends ExtraRequestNeeds = Record<never, never>,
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
      request: PickExtraRequest<ExtraNeeds>,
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
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      },
      consumes: ['response', 'outbound.http.head'],
      provides: {
        'inbound.http.head': required<HttpResponseHead>(),
        'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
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
      const { response, 'outbound.http.head': headResult, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(headResult, response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`${options.name}: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const value = response.value;
      if (!isStream(value)) {
        const scalar = options.encodeScalar(value as TScalar, upstreamHead);
        return {
          ...rest,
          'inbound.http.head': {
            status: upstreamHead.status,
            headers: scalar.headers,
          },
          'inbound.http.body': scalar.body,
        };
      }

      const sseStream = wrapSseStream(scope, value as Stream<TEvent, OperationStreamError>, producer =>
        options.createSseHandlers(extraInput as PickExtraRequest<ExtraNeeds>, producer));

      // Server-Sent Events clients accept only HTTP 200 for `text/event-stream`.
      // https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model
      return {
        ...rest,
        'inbound.http.head': {
          status: 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'inbound.http.body': sseHttpBody(sseStream),
      };
    },
  });
};
