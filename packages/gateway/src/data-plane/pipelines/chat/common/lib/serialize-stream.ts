import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from './json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';

export interface InterleavedItemEvent {
  readonly index: number;
  readonly kind: 'start' | 'delta' | 'end';
}

export interface SerializeInterleavedEventStreamOptions<Event> {
  readonly describe: (event: Event) => InterleavedItemEvent | undefined;
  readonly isTerminalError: (event: Event) => boolean;
  readonly transform?: (event: Event) => Event;
  readonly onEarlyStop?: () => void;
  readonly maxBufferBytes?: number;
  readonly bufferOverflowMessage: string;
  readonly unclosedItemMessage: string;
}

// Serializes interleaved item events so one item completes before the next
// begins, enforcing a byte bound on buffered frames so runaway streams yield
// an ordinary protocol Err instead of unbounded growth.
export const serializeInterleavedEventStream = async function* <Event>(
  items: AsyncIterable<Result<Event, ProtocolStreamError<HttpStreamError>>>,
  options: SerializeInterleavedEventStreamOptions<Event>,
): AsyncGenerator<Result<Event, ProtocolStreamError<HttpStreamError>>, void, unknown> {
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_COLLECTED_RESPONSE_BYTES;
  let current: number | undefined;
  let buffered: Event[] = [];
  let bufferedBytes = 0;

  const emit = (event: Event): Event =>
    options.transform === undefined ? event : options.transform(event);

  for await (const item of items) {
    if (!item.ok) {
      buffered = [];
      bufferedBytes = 0;
      yield item;
      return;
    }

    const work: Array<{ readonly events: readonly Event[]; cursor: number }> = [
      { events: [item.value], cursor: 0 },
    ];
    while (work.length > 0) {
      const batch = work.at(-1)!;
      if (batch.cursor === batch.events.length) {
        work.pop();
        continue;
      }
      const next = batch.events[batch.cursor++]!;
      if (options.isTerminalError(next)) {
        buffered = [];
        bufferedBytes = 0;
        yield { ok: true, value: emit(next) };
        options.onEarlyStop?.();
        return;
      }

      const descriptor = options.describe(next);
      if (
        current !== undefined
        && ((descriptor !== undefined && descriptor.index !== current) || (descriptor === undefined && buffered.length > 0))
      ) {
        bufferedBytes += estimateJsonValueBytes(next, maxBufferBytes - bufferedBytes + 1);
        if (bufferedBytes > maxBufferBytes) {
          buffered = [];
          bufferedBytes = 0;
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error(options.bufferOverflowMessage),
            },
          };
          options.onEarlyStop?.();
          return;
        }
        buffered.push(next);
        continue;
      }

      if (descriptor?.kind === 'start') current = descriptor.index;
      yield { ok: true, value: emit(next) };
      if (descriptor?.kind === 'end') {
        current = undefined;
        if (buffered.length > 0) {
          work.push({ events: buffered, cursor: 0 });
          buffered = [];
          bufferedBytes = 0;
        }
      }
    }
  }

  if (buffered.length > 0) {
    yield {
      ok: false,
      error: {
        kind: 'protocol',
        cause: new Error(options.unclosedItemMessage),
      },
    };
  }
};
