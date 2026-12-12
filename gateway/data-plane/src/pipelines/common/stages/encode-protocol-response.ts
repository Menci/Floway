import {
  renderOperationErrorResponse,
  type RenderedHttpError,
} from '../lib/errors.ts';
import { inboundHttpFramedValue } from '../lib/http-response.ts';
import {
  frameSseStream,
  type SseStreamHandlers,
} from '../lib/sse-stream.ts';
import type {
  GatewayServices,
  InboundHttpFramedValue,
  InboundProtocolResponse,
} from '../space.ts';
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
import type {
  BufferedHttpBody,
  SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  OperationError,
  OperationOk,
  OperationStreamError,
} from '@floway-dev/upstream';

export type EncodeProtocolResponseKey = 'response' | 'inbound.response';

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

export type EncodeProtocolResponseStageOptions<
  TEvent = never,
  TScalar = unknown,
  ReqNeeds extends TypedKeySpec = Record<never, never>,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
  TResponseKey extends EncodeProtocolResponseKey = 'response',
> = {
  readonly name: string;
  readonly responseKey?: TResponseKey;
  readonly needs?: ReqNeeds;
  readonly consumes?: ReqConsumes;
  readonly encodeScalar?: (value: TScalar) => BufferedHttpBody;
  readonly okHeaders?: (headers: HttpHeaders) => HttpHeaders;
  readonly sseStatus?: number;
  readonly keepAliveFrame?: SseWritableFrame;
  readonly createSseHandlers?: (
    request: PickTypedSpec<ReqNeeds>,
    producer: StageScope<GatewayServices>,
  ) => SseStreamHandlers<TEvent>;
} & ProtocolErrorRenderer;

const defineDirectProtocolResponseStep = <
  TEvent,
  TScalar,
  const ReqNeeds extends TypedKeySpec,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[],
>(
  name: string,
  needs: ReqNeeds,
  consumes: ReqConsumes,
  splitRequest: (reqRecord: Record<string, unknown>) => {
    readonly neededInput: PickTypedSpec<ReqNeeds>;
    readonly nextReq: Record<string, unknown>;
  },
  encodeResult: (
    response: Result<OperationOk<unknown>, OperationError<unknown>>,
    neededInput: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ) => InboundHttpFramedValue,
) =>
  defineStep({
    name,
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

const defineCollectedProtocolResponseStep = <
  const ReqNeeds extends TypedKeySpec,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[],
>(
  name: string,
  needs: ReqNeeds,
  consumes: ReqConsumes,
  splitRequest: (reqRecord: Record<string, unknown>) => {
    readonly neededInput: PickTypedSpec<ReqNeeds>;
    readonly nextReq: Record<string, unknown>;
  },
  encodeResult: (
    response: Result<OperationOk<unknown>, OperationError<unknown>>,
    neededInput: PickTypedSpec<ReqNeeds>,
    scope: StageScope<GatewayServices>,
  ) => InboundHttpFramedValue,
) =>
  defineStep({
    name,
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

type DirectProtocolResponseStep<
  TEvent,
  TScalar,
  ReqNeeds extends TypedKeySpec,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[],
> = ReturnType<typeof defineDirectProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes>>;

type CollectedProtocolResponseStep<
  ReqNeeds extends TypedKeySpec,
  ReqConsumes extends readonly (keyof ReqNeeds & string)[],
> = ReturnType<typeof defineCollectedProtocolResponseStep<ReqNeeds, ReqConsumes>>;

// Inbound counterpart to `createDecodeProtocolResponseStage`: translates a
// protocol response (error, scalar, or event stream) into the protocol-agnostic
// `'inbound.http.framed'` value consumed by `encodeHttpStage`.
export const createEncodeProtocolResponseStage = <
  TEvent = never,
  TScalar = unknown,
  const ReqNeeds extends TypedKeySpec = Record<never, never>,
  const ReqConsumes extends readonly (keyof ReqNeeds & string)[] = readonly [],
  const TResponseKey extends EncodeProtocolResponseKey = 'response',
>(
  options: EncodeProtocolResponseStageOptions<TEvent, TScalar, ReqNeeds, ReqConsumes, TResponseKey>,
): TResponseKey extends 'inbound.response'
  ? CollectedProtocolResponseStep<ReqNeeds, ReqConsumes>
  : DirectProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes> => {
  const needs = (options.needs ?? {}) as ReqNeeds;
  const consumes = (options.consumes ?? []) as ReqConsumes;
  const needKeys = Object.keys(needs);
  const renderError = resolveErrorRenderer(options);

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

  const encodeResult = (
    response: Result<OperationOk<unknown>, OperationError<unknown>>,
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
        scope.discard(body);
        throw new Error(`${options.name}: expected scalar response`);
      }
      const sseStream = frameSseStream(
        scope,
        body as Stream<TEvent, OperationStreamError>,
        producer => createSseHandlers(neededInput, producer),
        `Mid-stream panic in ${options.name}`,
      );
      return inboundHttpFramedValue(
        { status: options.sseStatus ?? head.status, headers },
        {
          kind: 'sse',
          stream: sseStream,
          ...(options.keepAliveFrame === undefined ? {} : { keepAliveFrame: options.keepAliveFrame }),
        },
      );
    }

    const scalarBody: BufferedHttpBody = options.encodeScalar !== undefined
      ? options.encodeScalar(body as TScalar)
      : { kind: 'json', value: body };
    return inboundHttpFramedValue({ status: head.status, headers }, scalarBody);
  };

  if (options.responseKey === 'inbound.response') {
    return defineCollectedProtocolResponseStep(
      options.name,
      needs,
      consumes,
      splitRequest,
      encodeResult,
    ) as TResponseKey extends 'inbound.response'
      ? CollectedProtocolResponseStep<ReqNeeds, ReqConsumes>
      : DirectProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes>;
  }

  return defineDirectProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes>(
    options.name,
    needs,
    consumes,
    splitRequest,
    encodeResult,
  ) as TResponseKey extends 'inbound.response'
    ? CollectedProtocolResponseStep<ReqNeeds, ReqConsumes>
    : DirectProtocolResponseStep<TEvent, TScalar, ReqNeeds, ReqConsumes>;
};
