import {
  filterResponseHeaders,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  renderOperationErrorResponse,
  type RenderedHttpError,
} from '../lib/errors.ts';
import {
  inboundHttpResponseValue,
  jsonResponseHeaders,
  sseResponseHeaders,
} from '../lib/http-response.ts';
import {
  wrapSseStream,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type { GatewayServices, InboundHttpResponseValue } from '../space.ts';
import {
  defineStep,
  err,
  isStream,
  required,
  service,
  type Err,
  type HttpHeaders,
  type Ok,
  type PickTypedSpec,
  type RequiredSlot,
  type Result,
  type Scope,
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
  ProtocolOperationError,
  ProtocolOperationResult,
  ProtocolResponse,
  ProtocolScalarResponse,
  ProtocolStreamEvent,
} from '@floway-dev/upstream';

interface EncodedScalarHttpResponse {
  readonly headers: HttpHeaders;
  readonly body: BufferedHttpBody;
}

export interface StreamCollector<TEvent, TResult, TError = RenderedHttpError> {
  push(event: TEvent): void;
  finish(): Result<TResult, TError>;
}

type HttpErrorRenderer<TError = OperationError<unknown>> =
  | {
    readonly renderError: (error: TError) => RenderedHttpError;
    readonly wrapNonJson?: never;
  }
  | {
    readonly wrapNonJson: (text: string, status: number) => unknown;
    readonly renderError?: never;
  };

const resolveErrorRenderer = <TError extends OperationError<unknown>>(
  options: HttpErrorRenderer<TError>,
): ((error: TError) => RenderedHttpError) => {
  if (options.renderError !== undefined) return options.renderError;
  return error => renderOperationErrorResponse(error, { wrapNonJson: options.wrapNonJson });
};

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

// Reads a Stream incrementally into a protocol collector and lets live stream
// panics propagate directly as stage panics. Target metering settles
// synchronously before terminal `Err` is yielded, so no post-error drain loop
// is required.
export const collectStream = async <TEvent, TResult, TError = RenderedHttpError>(
  scope: Pick<Scope, 'open'>,
  stream: Stream<TEvent, OperationStreamError>,
  collector: StreamCollector<TEvent, TResult, TError>,
  onStreamError: (error: OperationStreamError) => TError,
): Promise<Ok<TResult> | Err<TError>> => {
  const reader = scope.open(stream);
  try {
    for await (const item of reader) {
      if (!item.ok) {
        reader.discard();
        return err(onStreamError(item.error));
      }
      collector.push(item.value);
    }
    return collector.finish();
  } catch (error) {
    reader.discard();
    throw error;
  }
};

const encodeScalarHttpResponse = (
  upstreamHead: HttpResponseHead,
  scalar: EncodedScalarHttpResponse,
): InboundHttpResponseValue => ({
  head: {
    status: upstreamHead.status,
    headers: scalar.headers,
  },
  body: scalar.body,
});

const encodeSseHttpResponse = <TEvent>(
  scope: StageScope<GatewayServices>,
  upstreamHead: HttpResponseHead,
  stream: Stream<TEvent, OperationStreamError>,
  createHandlers: (producer: StageScope<GatewayServices>) => SseStreamHandlers<TEvent>,
  buildHeaders: (head: HttpResponseHead) => HttpHeaders = sseResponseHeaders,
  sseStatus?: number,
): InboundHttpResponseValue => inboundHttpResponseValue(
  {
    status: sseStatus ?? upstreamHead.status,
    headers: buildHeaders(upstreamHead),
  },
  {
    kind: 'sse',
    stream: wrapSseStream(scope, stream, createHandlers),
  },
);

const defineEncodeHttpStage = <
  TResponse extends Result<OperationOk<any>, OperationError<any>>,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
>(options: {
  readonly name: string;
  readonly needs?: ReqNeeds;
  readonly consumes?: ReqConsumes;
  readonly renderError: (error: TResponse extends Err<infer E> ? E : never) => RenderedHttpError;
  readonly encodeOk: (
    value: TResponse extends Ok<infer V> ? V : never,
    request: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ) => InboundHttpResponseValue | Promise<InboundHttpResponseValue>;
}) => {
  const needs = (options.needs ?? {}) as ReqNeeds;
  const consumes = (options.consumes ?? []) as ReqConsumes;
  const needKeys = Object.keys(needs);

  const splitRequest = (reqRecord: Record<string, unknown>) => {
    const neededInput: Record<string, unknown> = {};
    for (const key of needKeys) {
      if (Object.hasOwn(reqRecord, key)) {
        neededInput[key] = reqRecord[key];
      }
    }
    const nextReq: Record<string, unknown> = { ...reqRecord };
    for (const key of consumes) {
      delete nextReq[key];
    }
    return { neededInput: neededInput as PickTypedSpec<ReqNeeds>, nextReq };
  };

  const renderResult = async (
    response: TResponse,
    neededInput: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ): Promise<InboundHttpResponseValue> => {
    if (!response.ok) {
      return options.renderError(response.error as TResponse extends Err<infer E> ? E : never);
    }
    return await options.encodeOk(
      response.value as TResponse extends Ok<infer V> ? V : never,
      neededInput,
      scope,
    );
  };

  return defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: {
      needs,
      consumes,
    },
    response: {
      needs: {
        response: required<TResponse>(),
      },
      consumes: ['response'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    execute: async (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const res = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      const { response, ...rest } = res;
      return {
        ...rest,
        'inbound.http.response': await renderResult(response, neededInput, scope),
      };
    },
  });
};

export const createEncodeBufferedHttpStage = (
  options: {
    readonly name?: string;
  } & HttpErrorRenderer,
) =>
  defineEncodeHttpStage<Result<OperationOk<BufferedHttpBody>, OperationError<unknown>>>({
    name: options.name ?? 'gateway:encode-buffered-http',
    renderError: resolveErrorRenderer(options),
    encodeOk: ({ head, body }) => encodeScalarHttpResponse(head, bufferedScalarEncoder(body, head)),
  });

export const createEncodeJsonHttpStage = (
  options: {
    readonly name?: string;
  } & HttpErrorRenderer,
) => {
  const stageName = options.name ?? 'gateway:encode-json-http';
  return defineEncodeHttpStage<Result<OperationOk<unknown>, OperationError<unknown>>>({
    name: stageName,
    renderError: resolveErrorRenderer(options),
    encodeOk: ({ head, body }) => {
      if (isStream(body)) {
        throw new Error(`${stageName}: expected scalar response`);
      }
      return encodeScalarHttpResponse(head, jsonScalarEncoder(body, head));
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
    readonly encodeScalar: (
      value: ProtocolScalarResponse<Op>,
      head: HttpResponseHead,
    ) => EncodedScalarHttpResponse;
    readonly sseStatus?: number;
    readonly sseHeaders?: (head: HttpResponseHead) => HttpHeaders;
    readonly createSseHandlers: (
      request: PickTypedSpec<ExtraNeeds>,
      producer: StageScope<GatewayServices>,
    ) => SseStreamHandlers<ProtocolStreamEvent<Op>>;
  } & HttpErrorRenderer<ProtocolOperationError<Op>>,
) =>
  defineEncodeHttpStage<ProtocolOperationResult<Op>, ExtraNeeds, ExtraConsumes>({
    name: options.name,
    ...(options.needs !== undefined ? { needs: options.needs } : {}),
    ...(options.consumes !== undefined ? { consumes: options.consumes } : {}),
    renderError: resolveErrorRenderer(options),
    encodeOk: ({ head, body }, extraInput, scope) => {
      if (!isStream(body)) {
        return encodeScalarHttpResponse(head, options.encodeScalar(body as ProtocolScalarResponse<Op>, head));
      }
      return encodeSseHttpResponse(
        scope,
        head,
        body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>,
        producer => options.createSseHandlers(extraInput, producer),
        options.sseHeaders,
        options.sseStatus,
      );
    },
  });

type DualModeStreamOp = {
  [K in ProtocolOp]: ProtocolResponse<K> extends Stream<any, OperationStreamError> ? K : never;
}[ProtocolOp];

interface DualModeBaseNeeds {
  readonly stream: RequiredSlot<boolean>;
}

const encodeCollectedJsonHttpResponse = async <TEvent, TCollected>(
  scope: StageScope<GatewayServices>,
  head: HttpResponseHead,
  stream: Stream<TEvent, OperationStreamError>,
  options: {
    readonly collector: StreamCollector<TEvent, TCollected>;
    readonly renderStreamError: (cause: Error) => RenderedHttpError;
    readonly buildJsonHeaders: (head: HttpResponseHead) => HttpHeaders;
    readonly mapValue?: (value: TCollected, services: GatewayServices) => unknown;
  },
): Promise<InboundHttpResponseValue> => {
  const collected = await collectStream(
    scope,
    stream,
    options.collector,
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
    return collected.error;
  }
  const value = options.mapValue !== undefined
    ? options.mapValue(collected.value, scope.services)
    : collected.value;
  return encodeScalarHttpResponse(head, {
    headers: options.buildJsonHeaders(head),
    body: { kind: 'json', value },
  });
};

// Shared HTTP encoder for unary JSON endpoints backed by a streaming protocol
// pipeline. Uses the same abort-to-499 and failure-dump semantics as
// `createEncodeDualModeHttpStage`'s non-stream path.
export const createEncodeCollectedJsonHttpStage = <
  Op extends DualModeStreamOp,
  TCollected,
>(
  _op: Op,
  options: {
    readonly name: string;
    readonly createCollector: (
      head: HttpResponseHead,
      dump: GatewayServices['dump'],
    ) => StreamCollector<ProtocolStreamEvent<Op>, TCollected>;
    readonly mapValue?: (value: TCollected, services: GatewayServices) => unknown;
    readonly renderStreamError: (cause: Error) => RenderedHttpError;
    readonly jsonHeaders?: (head: HttpResponseHead) => HttpHeaders;
  } & HttpErrorRenderer<ProtocolOperationError<Op>>,
) => {
  const buildJsonHeaders = options.jsonHeaders ?? jsonResponseHeaders;
  return defineEncodeHttpStage<ProtocolOperationResult<Op>>({
    name: options.name,
    renderError: resolveErrorRenderer(options),
    encodeOk: ({ head, body }, _extraInput, scope) =>
      encodeCollectedJsonHttpResponse(
        scope,
        head,
        body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>,
        {
          collector: options.createCollector(head, scope.services.dump),
          renderStreamError: options.renderStreamError,
          buildJsonHeaders,
          ...(options.mapValue === undefined ? {} : { mapValue: options.mapValue }),
        },
      ),
  });
};

// Shared HTTP encoder for protocols whose internal pipeline always produces an
// event stream and delivers either an SSE stream or a collected JSON body
// according to the `stream` Space key. Abort during non-stream collection
// yields HTTP 499 with an empty body uniformly across protocols.
export const createEncodeDualModeHttpStage = <
  Op extends DualModeStreamOp,
  TCollected,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  _op: Op,
  options: {
    readonly name: string;
    readonly needs?: ExtraNeeds;
    readonly consumes?: ExtraConsumes;
    readonly createCollector: (
      head: HttpResponseHead,
      dump: GatewayServices['dump'],
    ) => StreamCollector<ProtocolStreamEvent<Op>, TCollected>;
    readonly renderStreamError: (cause: Error) => RenderedHttpError;
    readonly createSseHandlers: (
      request: PickTypedSpec<ExtraNeeds>,
      producer: StageScope<GatewayServices>,
    ) => SseStreamHandlers<ProtocolStreamEvent<Op>>;
    readonly jsonHeaders?: (head: HttpResponseHead) => HttpHeaders;
    readonly sseHeaders?: (head: HttpResponseHead) => HttpHeaders;
  } & HttpErrorRenderer<ProtocolOperationError<Op>>,
) => {
  const extraConsumes = options.consumes ?? [];
  const needs = {
    stream: required<boolean>(),
    ...options.needs,
  } as DualModeBaseNeeds & ExtraNeeds;
  const consumes = ['stream', ...extraConsumes] as readonly ['stream', ...ExtraConsumes];
  const buildJsonHeaders = options.jsonHeaders ?? jsonResponseHeaders;

  return defineEncodeHttpStage<ProtocolOperationResult<Op>, DualModeBaseNeeds & ExtraNeeds, readonly ['stream', ...ExtraConsumes]>({
    name: options.name,
    needs,
    consumes,
    renderError: resolveErrorRenderer(options),
    encodeOk: async ({ head, body }, request, scope) => {
      const { stream: rawStream, ...extraInput } = request as Record<string, unknown>;
      const wantsStream = rawStream as boolean;
      const stream = body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;

      if (!wantsStream) {
        return await encodeCollectedJsonHttpResponse(scope, head, stream, {
          collector: options.createCollector(head, scope.services.dump),
          renderStreamError: options.renderStreamError,
          buildJsonHeaders,
        });
      }

      return encodeSseHttpResponse(
        scope,
        head,
        stream,
        producer => options.createSseHandlers(extraInput as PickTypedSpec<ExtraNeeds>, producer),
        options.sseHeaders,
      );
    },
  });
};
