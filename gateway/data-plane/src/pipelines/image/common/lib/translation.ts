import {
  translateUpstreamError,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  createStream,
  err,
  isStream,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  operationOk,
  type HttpResponseHead,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
} from '@floway-dev/upstream';

// Adapts a `@floway-dev/translate/images` ProtocolFrame streaming trip across a
// cross-protocol image branch, mirroring `executePairwiseTranslation` in
// `pipelines/chat/common/lib/translate.ts`. Records `upstreamFrame` + `doneFrame`
// only when the winning stream is opened above `runFailoverStage`.
export const executeImageStreamTranslation = <
  TTargetScalar,
  TTargetItem,
  TTargetEvent,
  TSourceEvent,
  TSourceItem,
  TSourceError,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly trip: TranslateTrip<unknown, TSourceEvent, TTargetEvent>;
    readonly targetResponse: Result<
      OperationOk<TTargetScalar | Stream<TTargetItem, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly scalarToFrames?: (scalar: TTargetScalar) => readonly ProtocolFrame<TTargetEvent>[] | null;
    readonly renderEmptyScalarError?: (head: HttpResponseHead) => Err<OperationError<TSourceError>>;
    readonly unwrapTargetEvent: (item: TTargetItem) => TTargetEvent;
    readonly wrapSourceEvent: (event: TSourceEvent) => TSourceItem;
  },
): {
  readonly response: Result<
    OperationOk<Stream<TSourceItem, OperationStreamError>>,
    OperationError<TSourceError>
  >;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  const {
    targetApi,
    trip,
    targetResponse,
    scalarToFrames,
    renderEmptyScalarError,
    unwrapTargetEvent,
    wrapSourceEvent,
  } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError<TSourceError>(targetResponse.error, {
      targetApi,
      translateError: trip.error,
    });
  }

  const { head, body } = targetResponse.value;
  if (!isStream(body)) {
    if (scalarToFrames === undefined || renderEmptyScalarError === undefined) {
      throw new Error(`executeImageStreamTranslation(${targetApi}): received scalar target response without scalarToFrames`);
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
  }

  const translatedStream = createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceItem, OperationStreamError>> {
      const reader = producer.open(body);
      let sourceErr: OperationStreamError | null = null;
      let targetDrained = false;
      const targetFrames = (async function* (): AsyncGenerator<ProtocolFrame<TTargetEvent>> {
        for await (const item of reader) {
          if (!item.ok) {
            sourceErr = item.error;
            return;
          }
          if (producer.signal.aborted) return;
          const frame = eventFrame(unwrapTargetEvent(item.value));
          producer.services.dump?.upstreamFrame(frame);
          yield frame;
        }
        targetDrained = true;
        if (producer.signal.aborted) return;
        const done = doneFrame();
        producer.services.dump?.upstreamFrame(done);
        yield done;
      })();

      try {
        for await (const frame of trip.events(targetFrames)) {
          if (sourceErr !== null) break;
          if (producer.signal.aborted) return;
          if (frame.type === 'done') break;
          yield ok(wrapSourceEvent(frame.event));
        }
        if (sourceErr !== null) {
          yield err(sourceErr);
          return;
        }
        if (producer.signal.aborted) return;
        // Drain any trailing frames to native EOF so target metering settles
        // cleanly before host teardown aborts the call scope.
        while (!targetDrained && !producer.signal.aborted && !(await reader.next()).done) {
          // Drain remaining tail to native EOF.
        }
      } catch (error) {
        if (sourceErr !== null) {
          yield err(sourceErr);
          return;
        }
        if (producer.signal.aborted) return;
        throw error;
      } finally {
        reader.discard();
      }
    })(),
    { moveResources: [body] },
  );

  return {
    response: operationOk(head, translatedStream),
    upstreamTranslation: { targetApi },
  };
};
