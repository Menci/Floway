import {
  createStream,
  ok,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import type { LoweringStreamRestorer } from '@floway-dev/translate/lowering';
import type { OperationStreamError } from '@floway-dev/upstream';

export const restoreLoweredStream = <Event>(
  scope: Scope,
  stream: Stream<Event, OperationStreamError>,
  restorer: LoweringStreamRestorer<Event>,
): Stream<Event, OperationStreamError> =>
  createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<Event, OperationStreamError>> {
      const reader = producer.open(stream);
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          for (const event of restorer.push(item.value)) {
            yield event === item.value ? item : ok(event);
          }
        }
        for (const event of restorer.flush()) {
          yield ok(event);
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [stream] });
