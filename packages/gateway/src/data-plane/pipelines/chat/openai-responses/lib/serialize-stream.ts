import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result, StreamCursor } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { FlagId } from '@floway-dev/upstream';

export const shouldSerializeStreamItems = (flags: readonly FlagId[]): boolean =>
  flags.includes('serialize-stream-items');

interface ItemEvent {
  readonly index: number;
  readonly kind: 'start' | 'delta' | 'end';
}

const describeOpenAIResponsesItem = (event: OpenAIResponsesStreamEventEx): ItemEvent | undefined => {
  if (!('output_index' in event)) return undefined;
  return {
    index: event.output_index,
    kind: event.type === 'response.output_item.added'
      ? 'start'
      : event.type === 'response.output_item.done'
        ? 'end'
        : 'delta',
  };
};

// Serializes interleaved OpenAI Responses output items when required by client
// compatibility flags, enforcing a cheap byte bound on buffered frames so
// runaway interleaved streams yield an ordinary stream Err instead of panicking.
export const serializeOpenAIResponsesEventStream = async function* (
  cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>,
  maxBufferedBytes = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown> {
  let current: number | undefined;
  let buffered: OpenAIResponsesStreamEventEx[] = [];
  let bufferedBytes = 0;
  let sequence = 0;

  const stamp = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    const out = event.sequence_number === sequence ? event : { ...event, sequence_number: sequence };
    sequence += 1;
    return out;
  };

  for await (const item of cursor) {
    if (!item.ok) {
      buffered = [];
      bufferedBytes = 0;
      yield item;
      return;
    }

    const work: Array<{ readonly events: readonly OpenAIResponsesStreamEventEx[]; cursor: number }> = [
      { events: [item.value], cursor: 0 },
    ];
    while (work.length > 0) {
      const batch = work.at(-1)!;
      if (batch.cursor === batch.events.length) {
        work.pop();
        continue;
      }
      const next = batch.events[batch.cursor++]!;
      if (next.type === 'error' || next.type === 'response.failed') {
        buffered = [];
        bufferedBytes = 0;
        yield { ok: true, value: stamp(next) };
        cursor.discard();
        return;
      }

      const described = describeOpenAIResponsesItem(next);
      if (
        current !== undefined
        && ((described !== undefined && described.index !== current) || (described === undefined && buffered.length > 0))
      ) {
        bufferedBytes += estimateJsonValueBytes(next, maxBufferedBytes - bufferedBytes + 1);
        if (bufferedBytes > maxBufferedBytes) {
          buffered = [];
          bufferedBytes = 0;
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error('OpenAI Responses interleaved stream buffer exceeded maximum size.'),
            },
          };
          cursor.discard();
          return;
        }
        buffered.push(next);
        continue;
      }

      if (described?.kind === 'start') current = described.index;
      yield { ok: true, value: stamp(next) };
      if (described?.kind === 'end') {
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
        cause: new Error('Cannot serialize an interleaved OpenAI Responses stream whose active item never closed.'),
      },
    };
  }
};
