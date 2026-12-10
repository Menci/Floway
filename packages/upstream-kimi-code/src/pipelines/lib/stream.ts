import {
  carryResources,
  ok,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { OperationStreamError } from '@floway-dev/upstream';

export const mapKimiCodeStreamEvents = <TEvent>(
  scope: StageScope,
  stream: Stream<TEvent, OperationStreamError>,
  map: (event: TEvent) => TEvent,
): Stream<TEvent, OperationStreamError> =>
  transformStream(scope, stream, reader => (async function* () {
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield ok(map(item.value));
      }
    } finally {
      reader.discard();
    }
  })());

export const mapStreamResponse = <TEvent, TError>(
  result: Result<Stream<TEvent, OperationStreamError>, TError>,
  scope: StageScope,
  mapEvent: (event: TEvent) => TEvent,
): Result<Stream<TEvent, OperationStreamError>, TError> => {
  if (!result.ok) return result;
  const mapped = mapKimiCodeStreamEvents(scope, result.value, mapEvent);
  return carryResources(ok(mapped), mapped);
};
