import {
  isAbortedOperationStreamError,
  jsonHttpBody,
  jsonResponseHeaders,
  operationStreamErrorToError,
  sseHttpBody,
  sseResponseHeaders,
  wrapSseStream,
  type GatewayServices,
  type RenderedHttpError,
  type SseStreamHandlers,
} from '../../../common/index.ts';
import {
  collectStream,
  type StreamCollector,
} from '../lib/collect.ts';
import {
  defineStep,
  required,
  service,
  type HttpHeaders,
  type OptionalSlot,
  type RequiredSlot,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OperationStreamError,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

type DualModeChatOp = {
  [K in ProtocolOp]: ProtocolResponse<K> extends Stream<any, OperationStreamError> ? K : never;
}[ProtocolOp];

type StreamItemOf<T> = T extends Stream<infer TItem, OperationStreamError> ? TItem : never;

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

interface DualModeChatBaseNeeds {
  readonly stream: RequiredSlot<boolean>;
}

// Shared HTTP encoder for chat protocols whose internal pipeline always
// produces an event stream and delivers either an SSE stream or a collected
// JSON body according to the `stream` Space key. Abort during non-stream
// collection yields HTTP 499 with an empty body uniformly across protocols.
export const createEncodeDualModeChatHttpStage = <
  Op extends DualModeChatOp,
  TCollected,
  const ExtraNeeds extends ExtraRequestNeeds = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  _op: Op,
  options: {
    readonly name: string;
    readonly needs?: ExtraNeeds;
    readonly consumes?: ExtraConsumes;
    readonly renderError: (
      headResult: Result<HttpResponseHead, HttpTransportFailure>,
      error: ProtocolOperationError<Op>,
    ) => RenderedHttpError;
    readonly createCollector: (
      head: HttpResponseHead,
      dump: GatewayServices['dump'],
    ) => StreamCollector<StreamItemOf<ProtocolResponse<Op>>, TCollected>;
    readonly renderStreamError: (cause: Error) => RenderedHttpError;
    readonly createSseHandlers: (
      request: PickExtraRequest<ExtraNeeds>,
      producer: StageScope<GatewayServices>,
    ) => SseStreamHandlers<StreamItemOf<ProtocolResponse<Op>>>;
    readonly jsonHeaders?: (head: HttpResponseHead) => HttpHeaders;
    readonly sseHeaders?: (head: HttpResponseHead) => HttpHeaders;
  },
) => {
  type TEvent = StreamItemOf<ProtocolResponse<Op>>;
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const extraConsumes = options.consumes ?? [];
  const needs = {
    stream: required<boolean>(),
    ...options.needs,
  } as DualModeChatBaseNeeds & ExtraNeeds;
  const consumes = ['stream', ...extraConsumes] as readonly ['stream', ...ExtraConsumes];
  const buildJsonHeaders = options.jsonHeaders ?? jsonResponseHeaders;
  const buildSseHeaders = options.sseHeaders ?? sseResponseHeaders;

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
      const wantsStream = reqRecord.stream as boolean;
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
      const { response, 'outbound.http.head': headResult, ...restRes } = res;

      if (!response.ok) {
        const rendered = options.renderError(headResult, response.error);
        return {
          ...restRes,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`${options.name}: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const stream = response.value as Stream<TEvent, OperationStreamError>;

      if (!wantsStream) {
        const collected = await collectStream(
          scope,
          stream,
          options.createCollector(upstreamHead, scope.services.dump),
          (streamError): RenderedHttpError => {
            if (isAbortedOperationStreamError(streamError) || scope.signal.aborted) {
              return { head: { status: 499, headers: [] }, body: { kind: 'none' } };
            }
            const cause = operationStreamErrorToError(streamError);
            scope.services.dump?.failed(cause);
            return options.renderStreamError(cause);
          },
        );
        if (!collected.ok) {
          return {
            ...restRes,
            'inbound.http.head': collected.error.head,
            'inbound.http.body': collected.error.body,
          };
        }
        return {
          ...restRes,
          'inbound.http.head': {
            status: upstreamHead.status,
            headers: buildJsonHeaders(upstreamHead),
          },
          'inbound.http.body': jsonHttpBody(collected.value),
        };
      }

      const sseStream = wrapSseStream(scope, stream, producer =>
        options.createSseHandlers(extraInput as PickExtraRequest<ExtraNeeds>, producer));

      return {
        ...restRes,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: buildSseHeaders(upstreamHead),
        },
        'inbound.http.body': sseHttpBody(sseStream),
      };
    },
  });
};
