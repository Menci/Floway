import {
  ok,
  transformStream,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  UpstreamServices,
  UpstreamStreamError,
} from '@floway-dev/upstream';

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

export const kimiCodeMessagesWireBody = <T extends { readonly speed?: unknown }>(body: T): Omit<T, 'speed'> | T => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};
