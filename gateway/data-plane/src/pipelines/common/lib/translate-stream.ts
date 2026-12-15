import type { GatewayServices } from '../space.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { OperationStreamError } from '@floway-dev/upstream';

// Bridges a target-protocol Stream through a `@floway-dev/translate` event
// generator onto a lazy source-protocol Stream. Records `upstreamFrame` +
// `doneFrame` only when the winning stream is opened above `runFailoverStage`,
// surfaces upstream stream errors ahead of EOF-triggered translator failures,
// and drains any remaining tail to native EOF so target metering settles before
// host teardown aborts the call scope.
export const bridgeTranslatedStream = <
  TTargetItem,
  TTargetEvent,
  TSourceEvent,
  TSourceItem,
>(
  scope: StageScope<GatewayServices>,
  targetStream: Stream<TTargetItem, OperationStreamError>,
  options: {
    readonly translateEvents: (
      frames: AsyncIterable<ProtocolFrame<TTargetEvent>>,
    ) => AsyncIterable<ProtocolFrame<TSourceEvent>>;
    readonly unwrapTargetEvent: (item: TTargetItem) => TTargetEvent;
    readonly wrapSourceEvent: (event: TSourceEvent) => TSourceItem;
  },
): Stream<TSourceItem, OperationStreamError> => {
  const { translateEvents, unwrapTargetEvent, wrapSourceEvent } = options;
  return createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceItem, OperationStreamError>> {
      const reader = producer.open(targetStream);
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
        for await (const frame of translateEvents(targetFrames)) {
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
        while (!targetDrained && !producer.signal.aborted && !(await reader.next()).done) {
          // Drain remaining tail to native EOF so target metering settles cleanly.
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
    { moveResources: [targetStream] },
  );
};
