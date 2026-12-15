import {
  bridgeTranslatedStream,
  translateUpstreamError,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  createStream,
  isStream,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  operationOk,
  type HttpResponseHead,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
  type ProtocolError,
  type ProtocolOp,
} from '@floway-dev/upstream';

export const executeImageStreamTranslation = <
  SourceOp extends ProtocolOp,
  TTargetItem,
  TTargetEvent,
  TSourceEvent,
  TSourceItem,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly sourceApi: SourceOp;
    readonly targetApi: DumpTargetApi;
    readonly trip: TranslateTrip<unknown, TSourceEvent, TTargetEvent>;
    readonly targetResponse: Result<
      OperationOk<Stream<TTargetItem, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly unwrapTargetEvent: (item: TTargetItem) => TTargetEvent;
    readonly wrapSourceEvent: (event: TSourceEvent) => TSourceItem;
  },
): {
  readonly response: Result<
    OperationOk<Stream<TSourceItem, OperationStreamError>>,
    OperationError<ProtocolError<SourceOp>>
  >;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  const {
    targetApi,
    trip,
    targetResponse,
    unwrapTargetEvent,
    wrapSourceEvent,
  } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError<ProtocolError<SourceOp>>(targetResponse.error, {
      targetApi,
      translateError: trip.error,
    });
  }

  const { head, body } = targetResponse.value;
  const translatedStream = bridgeTranslatedStream(scope, body, {
    translateEvents: trip.events,
    unwrapTargetEvent,
    wrapSourceEvent,
  });

  return {
    response: operationOk(head, translatedStream),
    upstreamTranslation: { targetApi },
  };
};

// Translates a dual-mode (scalar JSON or SSE stream) image target onto a lazy
// source-protocol stream. Empty scalar payloads fail synchronously via
// `renderEmptyScalarError` before headers are emitted so failover can advance.
export const executeImageResponseTranslation = <
  SourceOp extends ProtocolOp,
  TTargetScalar,
  TTargetItem,
  TTargetEvent,
  TSourceEvent,
  TSourceItem,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly sourceApi: SourceOp;
    readonly targetApi: DumpTargetApi;
    readonly trip: TranslateTrip<unknown, TSourceEvent, TTargetEvent>;
    readonly targetResponse: Result<
      OperationOk<TTargetScalar | Stream<TTargetItem, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly scalarToFrames: (scalar: TTargetScalar) => readonly ProtocolFrame<TTargetEvent>[] | null;
    readonly renderEmptyScalarError: (head: HttpResponseHead) => Err<OperationError<ProtocolError<SourceOp>>>;
    readonly unwrapTargetEvent: (item: TTargetItem) => TTargetEvent;
    readonly wrapSourceEvent: (event: TSourceEvent) => TSourceItem;
  },
): {
  readonly response: Result<
    OperationOk<Stream<TSourceItem, OperationStreamError>>,
    OperationError<ProtocolError<SourceOp>>
  >;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  const {
    sourceApi,
    targetApi,
    trip,
    targetResponse,
    scalarToFrames,
    renderEmptyScalarError,
    unwrapTargetEvent,
    wrapSourceEvent,
  } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError<ProtocolError<SourceOp>>(targetResponse.error, {
      targetApi,
      translateError: trip.error,
    });
  }

  const { head, body } = targetResponse.value;
  if (isStream(body)) {
    return executeImageStreamTranslation(scope, {
      sourceApi,
      targetApi,
      trip,
      targetResponse: operationOk(head, body),
      unwrapTargetEvent,
      wrapSourceEvent,
    });
  }

  const frames = scalarToFrames(body);
  if (frames === null) {
    return {
      response: renderEmptyScalarError(head),
      upstreamTranslation: { targetApi },
    };
  }

  const translatedStream = createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceItem, OperationStreamError>> {
      const inputFrames = (async function* (): AsyncGenerator<ProtocolFrame<TTargetEvent>> {
        for (const frame of frames) {
          if (producer.signal.aborted) return;
          yield frame;
        }
      })();
      for await (const frame of trip.events(inputFrames)) {
        if (producer.signal.aborted) return;
        if (frame.type === 'done') break;
        yield ok(wrapSourceEvent(frame.event));
      }
    })(),
  );

  return {
    response: operationOk(head, translatedStream),
    upstreamTranslation: { targetApi },
  };
};
