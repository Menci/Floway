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
  EARLY_STREAM_GRACE_PERIOD_MS,
  waitForCallOrTimeout,
  wrapEarlySseStream,
  wrapSseStream,
  type SettledCallOutcome,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type { GatewayServices, InboundHttpResponseValue } from '../space.ts';
import {
  defineStep,
  err,
  isStream,
  required,
  service,
  setHeader,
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
import {
  isEarlyStreamResponseEnabled,
  type BufferedHttpBody,
  type SseWritableFrame,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/common';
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

interface EarlyStreamEncodeConfig<TEvent, ReqNeeds extends TypedKeySpec> {
  readonly protocol: StreamingHttpProtocol;
  readonly wantsStream: (request: PickTypedSpec<ReqNeeds>) => boolean;
  readonly sseHeaders: () => HttpHeaders;
  readonly createSseHandlers: (
    request: PickTypedSpec<ReqNeeds>,
    producer: StageScope<GatewayServices>,
  ) => SseStreamHandlers<TEvent>;
  readonly formatErrorFrames: (
    response: RenderedHttpError,
    dump: GatewayServices['dump'],
  ) => readonly SseWritableFrame[];
}

const defineEncodeHttpStage = <
  TResponse extends Result<OperationOk<any>, OperationError<any>>,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
  TEvent = never,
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
  readonly earlyStream?: EarlyStreamEncodeConfig<TEvent, ReqNeeds>;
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

  const finishExecute = async (
    neededInput: PickTypedSpec<ReqNeeds>,
    call: Promise<{ readonly response: TResponse } & Record<string, unknown>>,
    scope: StageScope<GatewayServices>,
  ): Promise<Record<string, unknown>> => {
    const earlyStream = options.earlyStream;
    const wantsEarlyStream = earlyStream !== undefined
      && isEarlyStreamResponseEnabled(scope.services.auth.clientSettings, earlyStream.protocol)
      && earlyStream.wantsStream(neededInput);

    if (!wantsEarlyStream) {
      const res = await call;
      const { response, ...rest } = res;
      return {
        ...rest,
        'inbound.http.response': await renderResult(response, neededInput, scope),
      };
    }

    const settledCall: Promise<SettledCallOutcome<{ readonly response: TResponse } & Record<string, unknown>>> = call.then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const grace = await waitForCallOrTimeout(settledCall, scope.signal, EARLY_STREAM_GRACE_PERIOD_MS);
    if (grace.kind === 'aborted') {
      scope.cancel(call);
      return {
        'inbound.http.response': {
          head: { status: 499, headers: [] },
          body: { kind: 'none' },
        },
      };
    }
    if (grace.kind === 'settled') {
      if (!grace.outcome.ok) throw grace.outcome.error;
      const { response, ...rest } = grace.outcome.value;
      return {
        ...rest,
        'inbound.http.response': await renderResult(response, neededInput, scope),
      };
    }

    const headers = setHeader(earlyStream.sseHeaders(), 'x-accel-buffering', 'no');
    const stream = wrapEarlySseStream<TEvent, TResponse>(scope, call, settledCall, {
      createHandlers: producer => earlyStream.createSseHandlers(neededInput, producer),
      renderError: options.renderError,
      formatErrorFrames: earlyStream.formatErrorFrames,
    });
    return {
      'inbound.http.response': inboundHttpResponseValue(
        { status: 200, headers },
        { kind: 'sse', stream },
      ),
    };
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
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    // Synchronous trampoline drops `req` and `nextReq` from the stack before
    // any await so multi-MB request payloads stay eligible for GC during slow
    // upstream TTFB and streaming.
    execute: (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const call = scope.next(nextReq as Parameters<typeof scope.next>[0]);
      return finishExecute(
        neededInput,
        call as Promise<{ readonly response: TResponse } & Record<string, unknown>>,
        scope,
      ) as ReturnType<typeof scope.next> & Promise<{ 'inbound.http.response': InboundHttpResponseValue }>;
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
    readonly earlyStream?: {
      readonly protocol: StreamingHttpProtocol;
      readonly wantsStream: (request: PickTypedSpec<ExtraNeeds>) => boolean;
      readonly formatErrorFrames: (
        response: RenderedHttpError,
        dump: GatewayServices['dump'],
      ) => readonly SseWritableFrame[];
    };
  } & HttpErrorRenderer<ProtocolOperationError<Op>>,
) => {
  const buildSseHeaders = options.sseHeaders ?? sseResponseHeaders;
  return defineEncodeHttpStage<ProtocolOperationResult<Op>, ExtraNeeds, ExtraConsumes, ProtocolStreamEvent<Op>>({
    name: options.name,
    ...(options.needs !== undefined ? { needs: options.needs } : {}),
    ...(options.consumes !== undefined ? { consumes: options.consumes } : {}),
    renderError: resolveErrorRenderer(options),
    ...(options.earlyStream !== undefined
      ? {
          earlyStream: {
            protocol: options.earlyStream.protocol,
            wantsStream: options.earlyStream.wantsStream,
            sseHeaders: () => buildSseHeaders({ status: options.sseStatus ?? 200, headers: [] }),
            createSseHandlers: options.createSseHandlers,
            formatErrorFrames: options.earlyStream.formatErrorFrames,
          },
        }
      : {}),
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
};

type DualModeStreamOp = {
  [K in ProtocolOp]: ProtocolResponse<K> extends Stream<any, OperationStreamError> ? K : never;
}[ProtocolOp];

interface DualModeBaseNeeds {
  readonly stream: RequiredSlot<boolean>;
}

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
    readonly earlyStream?: {
      readonly protocol: StreamingHttpProtocol;
      readonly formatErrorFrames: (
        response: RenderedHttpError,
        dump: GatewayServices['dump'],
      ) => readonly SseWritableFrame[];
    };
  } & HttpErrorRenderer<ProtocolOperationError<Op>>,
) => {
  const extraConsumes = options.consumes ?? [];
  const needs = {
    stream: required<boolean>(),
    ...options.needs,
  } as DualModeBaseNeeds & ExtraNeeds;
  const consumes = ['stream', ...extraConsumes] as readonly ['stream', ...ExtraConsumes];
  const buildJsonHeaders = options.jsonHeaders ?? jsonResponseHeaders;
  const buildSseHeaders = options.sseHeaders ?? sseResponseHeaders;

  return defineEncodeHttpStage<
    ProtocolOperationResult<Op>,
    DualModeBaseNeeds & ExtraNeeds,
    readonly ['stream', ...ExtraConsumes],
    ProtocolStreamEvent<Op>
  >({
    name: options.name,
    needs,
    consumes,
    renderError: resolveErrorRenderer(options),
    ...(options.earlyStream !== undefined
      ? {
          earlyStream: {
            protocol: options.earlyStream.protocol,
            wantsStream: request => (request as Record<string, unknown>).stream as boolean,
            sseHeaders: () => buildSseHeaders({ status: 200, headers: [] }),
            createSseHandlers: (request, producer) => {
              const { stream: _stream, ...extraInput } = request as Record<string, unknown>;
              return options.createSseHandlers(extraInput as PickTypedSpec<ExtraNeeds>, producer);
            },
            formatErrorFrames: options.earlyStream.formatErrorFrames,
          },
        }
      : {}),
    encodeOk: async ({ head, body }, request, scope) => {
      const { stream: rawStream, ...extraInput } = request as Record<string, unknown>;
      const wantsStream = rawStream as boolean;
      const stream = body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;

      if (!wantsStream) {
        const collected = await collectStream(
          scope,
          stream,
          options.createCollector(head, scope.services.dump),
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
        return encodeScalarHttpResponse(head, {
          headers: buildJsonHeaders(head),
          body: { kind: 'json', value: collected.value },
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
