import {
  abortedOperationStreamReason,
  filterResponseHeaders,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  renderOperationErrorResponse,
  type RenderedHttpError,
} from '../lib/errors.ts';
import {
  encodeBufferedHttpResponse,
  inboundHttpResponseValue,
  sseResponseHeaders,
} from '../lib/http-response.ts';
import {
  encodeSseByteStream,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type {
  GatewayServices,
  InboundHttpResponseValue,
  InboundProtocolResponse,
} from '../space.ts';
import type { ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import {
  createStream,
  defineStep,
  err,
  isStream,
  ok,
  optional,
  required,
  service,
  setHeader,
  type HttpHeaders,
  type PickTypedSpec,
  type Result,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type {
  BufferedHttpBody,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  AbortedFailure,
  OperationError,
  OperationOk,
  OperationStreamError,
} from '@floway-dev/upstream';

type ProtocolErrorRenderer =
  | {
    readonly renderError: (error: OperationError<unknown>) => RenderedHttpError;
    readonly wrapNonJson?: never;
  }
  | {
    readonly wrapNonJson: (text: string, status: number) => unknown;
    readonly renderError?: never;
  };

const resolveErrorRenderer = (
  options: ProtocolErrorRenderer,
): ((error: OperationError<unknown>) => RenderedHttpError) => {
  if (options.renderError !== undefined) return options.renderError;
  return error => renderOperationErrorResponse(error, { wrapNonJson: options.wrapNonJson });
};

type SseStreamEncoderOption<TEvent, ReqNeeds extends TypedKeySpec> = {
  readonly kind: 'sse';
  readonly sseStatus?: number;
  readonly keepAliveFrame:
    | SseWritableFrame
    | ((clientSettings: ResolvedClientSettings) => SseWritableFrame);
  readonly createHandlers: (
    request: PickTypedSpec<ReqNeeds>,
    producer: StageScope<GatewayServices>,
  ) => SseStreamHandlers<TEvent>;
};

type BytesStreamEncoderOption = {
  readonly kind: 'bytes';
  readonly panicLogMessage: string;
};

type StreamEncoderOption<TEvent, ReqNeeds extends TypedKeySpec> =
  | SseStreamEncoderOption<TEvent, ReqNeeds>
  | BytesStreamEncoderOption;

type EncodeProtocolResponseBaseOptions<
  TScalar = unknown,
  ReqNeeds extends TypedKeySpec = Record<never, never>,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
> = {
  readonly name: string;
  readonly needs?: ReqNeeds;
  readonly consumes?: ReqConsumes;
  readonly encodeScalar?: (value: TScalar) => BufferedHttpBody;
  readonly okHeaders?: (headers: HttpHeaders) => HttpHeaders;
} & ProtocolErrorRenderer;

type EncodeProtocolResponseStageOptions<
  TEvent = never,
  TScalar = unknown,
  ReqNeeds extends TypedKeySpec = Record<never, never>,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
> = EncodeProtocolResponseBaseOptions<TScalar, ReqNeeds, ReqConsumes> & {
  readonly stream?: StreamEncoderOption<TEvent, ReqNeeds>;
};

const EMPTY_NEEDED_INPUT: Record<string, unknown> = Object.freeze({});

const abortedFailure = (signal: AbortSignal): AbortedFailure =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

// Adapts a raw binary upstream stream directly onto wire `Stream<Uint8Array>`
// without keep-alive framing; mid-stream transport failures and panics record
// dump failure and close the byte stream cleanly.
const encodeRawByteStream = (
  scope: StageScope<GatewayServices>,
  stream: Stream<Uint8Array, OperationStreamError>,
  panicLogMessage: string,
): Stream<Uint8Array, AbortedFailure> =>
  createStream(
    scope,
    producer =>
      (async function* (): AsyncGenerator<Result<Uint8Array, AbortedFailure>> {
        const reader = producer.open(stream);
        const signal = producer.signal;

        try {
          for await (const item of reader) {
            if (signal.aborted) {
              yield err(abortedFailure(signal));
              return;
            }
            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error)) {
                const reason = abortedOperationStreamReason(item.error);
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                return;
              }
              producer.services.dump?.failed(operationStreamErrorToError(item.error));
              return;
            }
            if (item.value.byteLength > 0) {
              yield ok(item.value);
            }
          }
        } catch (panic) {
          if (!signal.aborted) {
            producer.log.error(panicLogMessage, panic);
            producer.services.dump?.failed(panic);
            return;
          }
          throw panic;
        } finally {
          reader.discard();
        }
      })(),
    { moveResources: [stream] },
  );

const createRequestSplitter = <
  ReqNeeds extends TypedKeySpec,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[],
>(
  needKeys: readonly string[],
  consumes: ReqConsumes,
): ((reqRecord: Record<string, unknown>) => {
  readonly neededInput: PickTypedSpec<ReqNeeds>;
  readonly nextReq: Record<string, unknown>;
}) => {
  if (needKeys.length === 0) {
    return reqRecord => ({
      neededInput: EMPTY_NEEDED_INPUT as PickTypedSpec<ReqNeeds>,
      nextReq: reqRecord,
    });
  }
  const pickNeeded = (reqRecord: Record<string, unknown>): PickTypedSpec<ReqNeeds> => {
    const neededInput: Record<string, unknown> = {};
    for (const key of needKeys) {
      if (Object.hasOwn(reqRecord, key)) {
        neededInput[key] = reqRecord[key];
      }
    }
    return neededInput as PickTypedSpec<ReqNeeds>;
  };
  if (consumes.length === 0) {
    return reqRecord => ({ neededInput: pickNeeded(reqRecord), nextReq: reqRecord });
  }
  return reqRecord => {
    const nextReq: Record<string, unknown> = { ...reqRecord };
    for (const key of consumes) {
      delete nextReq[key];
    }
    return { neededInput: pickNeeded(reqRecord), nextReq };
  };
};

type DirectResponseSlot<TStreamItem, TScalar> = Result<
  OperationOk<([TStreamItem] extends [never] ? never : Stream<TStreamItem, OperationStreamError>) | TScalar>,
  OperationError<unknown>
>;

const buildProtocolResponseEncoder = <
  TEvent,
  TScalar,
  const ReqNeeds extends TypedKeySpec,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[],
>(
  options: EncodeProtocolResponseStageOptions<TEvent, TScalar, ReqNeeds, ReqConsumes>,
) => {
  const needs = (options.needs ?? {}) as ReqNeeds;
  const consumes = (options.consumes ?? []) as ReqConsumes;
  const splitRequest = createRequestSplitter<ReqNeeds, ReqConsumes>(Object.keys(needs), consumes);
  const renderError = resolveErrorRenderer(options);

  const encodeResult = (
    response: InboundProtocolResponse,
    earlyStreamCommitted: boolean | undefined,
    neededInput: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ): InboundHttpResponseValue => {
    if (!response.ok) {
      const rendered = renderError(response.error);
      return encodeBufferedHttpResponse(rendered.head, rendered.body);
    }

    const { head, body } = response.value;
    const rawHeaders = options.okHeaders !== undefined ? options.okHeaders(head.headers) : head.headers;

    if (isStream(body)) {
      const streamOption = options.stream;
      if (streamOption === undefined) {
        throw new Error(`${options.name}: expected scalar response`);
      }

      if (streamOption.kind === 'bytes') {
        const byteStream = encodeRawByteStream(
          scope,
          body as Stream<Uint8Array, OperationStreamError>,
          streamOption.panicLogMessage,
        );
        return inboundHttpResponseValue(
          { status: head.status, headers: filterResponseHeaders(rawHeaders) },
          byteStream,
        );
      }

      const keepAliveFrame = typeof streamOption.keepAliveFrame === 'function'
        ? streamOption.keepAliveFrame(scope.services.auth.clientSettings)
        : streamOption.keepAliveFrame;
      const baseSseHeaders = sseResponseHeaders({ headers: rawHeaders });
      const headers = earlyStreamCommitted === true
        ? setHeader(baseSseHeaders, 'x-accel-buffering', 'no')
        : baseSseHeaders;
      const byteStream = encodeSseByteStream(
        scope,
        body as Stream<TEvent, OperationStreamError>,
        producer => streamOption.createHandlers(neededInput, producer),
        keepAliveFrame,
        { flushOnStart: earlyStreamCommitted === true },
      );
      return inboundHttpResponseValue(
        { status: streamOption.sseStatus ?? head.status, headers },
        byteStream,
      );
    }

    const scalarBody: BufferedHttpBody = options.encodeScalar !== undefined
      ? options.encodeScalar(body as TScalar)
      : { kind: 'json', value: body };
    return encodeBufferedHttpResponse({ status: head.status, headers: rawHeaders }, scalarBody);
  };

  return { needs, consumes, splitRequest, encodeResult };
};

const buildDirectEncodeProtocolResponseStage = <
  TEvent,
  TScalar,
  const ReqNeeds extends TypedKeySpec,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[],
>(
  options: EncodeProtocolResponseStageOptions<TEvent, TScalar, ReqNeeds, ReqConsumes>,
) => {
  const { needs, consumes, splitRequest, encodeResult } = buildProtocolResponseEncoder(options);
  return defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: { needs, consumes },
    response: {
      needs: {
        response: required<DirectResponseSlot<TEvent, TScalar>>(),
        'inbound.http.earlyStreamCommitted': optional<boolean>(),
      },
      consumes: ['response', 'inbound.http.earlyStreamCommitted'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    execute: async (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const {
        response,
        'inbound.http.earlyStreamCommitted': earlyStreamCommitted,
        ...rest
      } = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      return {
        ...rest,
        'inbound.http.response': encodeResult(response, earlyStreamCommitted, neededInput, scope),
      };
    },
  });
};

type DirectEncodeProtocolResponseStep<
  TStreamItem,
  TScalar,
  ReqNeeds extends TypedKeySpec,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[],
> = ReturnType<typeof buildDirectEncodeProtocolResponseStage<TStreamItem, TScalar, ReqNeeds, ReqConsumes>>;

export function createEncodeProtocolResponseStage<
  TScalar = unknown,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
>(
  options: EncodeProtocolResponseBaseOptions<TScalar, ReqNeeds, ReqConsumes> & {
    readonly stream: BytesStreamEncoderOption;
  },
): DirectEncodeProtocolResponseStep<Uint8Array, TScalar, ReqNeeds, ReqConsumes>;

export function createEncodeProtocolResponseStage<
  TEvent = never,
  TScalar = unknown,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
>(
  options: EncodeProtocolResponseBaseOptions<TScalar, ReqNeeds, ReqConsumes> & {
    readonly stream?: SseStreamEncoderOption<TEvent, ReqNeeds>;
  },
): DirectEncodeProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes>;

export function createEncodeProtocolResponseStage<
  TEvent = never,
  TScalar = unknown,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
>(
  options: EncodeProtocolResponseStageOptions<TEvent, TScalar, ReqNeeds, ReqConsumes>,
) {
  return buildDirectEncodeProtocolResponseStage(options);
}

export const createEncodeInboundProtocolResponseStage = <
  TEvent = never,
  TScalar = unknown,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
>(
  options: EncodeProtocolResponseStageOptions<TEvent, TScalar, ReqNeeds, ReqConsumes>,
) => {
  const { needs, consumes, splitRequest, encodeResult } = buildProtocolResponseEncoder(options);
  return defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: { needs, consumes },
    response: {
      needs: {
        'inbound.response': required<InboundProtocolResponse>(),
        'inbound.http.earlyStreamCommitted': optional<boolean>(),
      },
      consumes: ['inbound.response', 'inbound.http.earlyStreamCommitted'],
      provides: {
        'inbound.http.response': required<InboundHttpResponseValue>(),
      },
    },
    execute: async (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const {
        'inbound.response': response,
        'inbound.http.earlyStreamCommitted': earlyStreamCommitted,
        ...rest
      } = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      return {
        ...rest,
        'inbound.http.response': encodeResult(response, earlyStreamCommitted, neededInput, scope),
      };
    },
  });
};
