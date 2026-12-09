import {
  carryResources,
  ok,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { UpstreamServices, UpstreamStreamError } from '@floway-dev/upstream';

export const mapKimiCodeStreamEvents = <TEvent>(
  scope: StageScope<UpstreamServices>,
  stream: Stream<TEvent, UpstreamStreamError>,
  map: (event: TEvent) => TEvent,
): Stream<TEvent, UpstreamStreamError> =>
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
  result: Result<Stream<TEvent, UpstreamStreamError>, TError>,
  scope: StageScope<UpstreamServices>,
  mapEvent: (event: TEvent) => TEvent,
): Result<Stream<TEvent, UpstreamStreamError>, TError> => {
  if (!result.ok) return result;
  const mapped = mapKimiCodeStreamEvents(scope, result.value, mapEvent);
  return carryResources(ok(mapped), mapped);
};
