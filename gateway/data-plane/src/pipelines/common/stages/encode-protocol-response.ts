import {
  renderOperationErrorResponse,
  type RenderedHttpError,
} from '../lib/errors.ts';
import {
  frameSseStream,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type {
  GatewayServices,
  InboundHttpFramedValue,
  InboundProtocolResponse,
} from '../space.ts';
import type { ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import {
  carryResources,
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
import type {
  BufferedHttpBody,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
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

type DirectResponseSlot<TEvent, TScalar> = Result<
  OperationOk<([TEvent] extends [never] ? never : Stream<TEvent, OperationStreamError>) | TScalar>,
  OperationError<unknown>
>;

type EncodeProtocolResponseStageOptions<
  TEvent = never,
  TScalar = unknown,
  ReqNeeds extends TypedKeySpec = Record<never, never>,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
> = {
  readonly name: string;
  readonly needs?: ReqNeeds;
  readonly consumes?: ReqConsumes;
  readonly encodeScalar?: (value: TScalar) => BufferedHttpBody;
  readonly okHeaders?: (headers: HttpHeaders) => HttpHeaders;
  readonly sseStatus?: number;
  readonly keepAliveFrame?: SseWritableFrame | ((clientSettings: ResolvedClientSettings) => SseWritableFrame | undefined);
  readonly createSseHandlers?: (
    request: PickTypedSpec<ReqNeeds>,
    producer: StageScope<GatewayServices>,
  ) => SseStreamHandlers<TEvent>;
} & ProtocolErrorRenderer;

const EMPTY_NEEDED_INPUT: Record<string, unknown> = Object.freeze({});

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
    neededInput: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ): InboundHttpFramedValue => {
    if (!response.ok) {
      return renderError(response.error);
    }

    const { head, body } = response.value;
    const headers = options.okHeaders !== undefined ? options.okHeaders(head.headers) : head.headers;

    if (isStream(body)) {
      const { createSseHandlers } = options;
      if (createSseHandlers === undefined) {
        throw new Error(`${options.name}: expected scalar response`);
      }
      const sseStream = frameSseStream(
        scope,
        body as Stream<TEvent, OperationStreamError>,
        producer => createSseHandlers(neededInput, producer),
      );
      const keepAliveFrame = typeof options.keepAliveFrame === 'function'
        ? options.keepAliveFrame(scope.services.auth.clientSettings)
        : options.keepAliveFrame;
      return carryResources(
        {
          head: { status: options.sseStatus ?? head.status, headers },
          body: {
            kind: 'sse' as const,
            stream: sseStream,
            ...(keepAliveFrame === undefined ? {} : { keepAliveFrame }),
          },
        },
        sseStream,
      );
    }

    const scalarBody: BufferedHttpBody = options.encodeScalar !== undefined
      ? options.encodeScalar(body as TScalar)
      : { kind: 'json', value: body };
    return { head: { status: head.status, headers }, body: scalarBody };
  };

  return { needs, consumes, splitRequest, encodeResult };
};

export const createEncodeProtocolResponseStage = <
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
        response: required<DirectResponseSlot<TEvent, TScalar>>(),
      },
      consumes: ['response'],
      provides: {
        'inbound.http.framed': required<InboundHttpFramedValue>(),
      },
    },
    execute: async (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const { response, ...rest } = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      return {
        ...rest,
        'inbound.http.framed': encodeResult(response, neededInput, scope),
      };
    },
  });
};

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
      },
      consumes: ['inbound.response'],
      provides: {
        'inbound.http.framed': required<InboundHttpFramedValue>(),
      },
    },
    execute: async (req, scope) => {
      const { neededInput, nextReq } = splitRequest(req as Record<string, unknown>);
      const { 'inbound.response': response, ...rest } = await scope.next(nextReq as Parameters<typeof scope.next>[0]);
      return {
        ...rest,
        'inbound.http.framed': encodeResult(response, neededInput, scope),
      };
    },
  });
};
