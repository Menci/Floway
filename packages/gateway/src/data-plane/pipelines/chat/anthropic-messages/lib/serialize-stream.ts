import { estimateJsonValueBytes } from '../../common/lib/json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { FlagId } from '@floway-dev/upstream';

const DEFAULT_MAX_SERIALIZE_BUFFER_BYTES = 16 * 1024 * 1024;

export const shouldSerializeAnthropicStreamItems = (
  flags: readonly FlagId[],
  userAgent: string | undefined,
): boolean => {
  if (flags.includes('serialize-stream-items')) return true;
  if (userAgent === undefined) return false;
  // These SDK releases keep convenience-event state on the latest block rather
  // than the delta's owner.
  // https://github.com/vercel/ai/blob/2136151c3c249b86191bbbb7e7655d23df8947a2/packages/anthropic/src/anthropic-language-model.ts#L2732-L2747
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/lib/MessageStream.ts#L459-L509
  return /(?:^|\s)ai-sdk-anthropic\/4\.0\.71(?:\s|$)/.test(userAgent)
    || /(?:^|\s)Anthropic\/JS 0\.131\.0(?:\s|$)/.test(userAgent);
};

interface ItemEvent {
  readonly index: number;
  readonly kind: 'start' | 'delta' | 'end';
}

const describeAnthropicEvent = (event: AnthropicMessagesStreamEventEx): ItemEvent | undefined => {
  if (event.type === 'content_block_start') return { index: event.index, kind: 'start' };
  if (event.type === 'content_block_delta') return { index: event.index, kind: 'delta' };
  if (event.type === 'content_block_stop') return { index: event.index, kind: 'end' };
  return undefined;
};

export const serializeAnthropicMessagesEventStream = async function* (
  items: AsyncIterable<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>>,
  enabled: boolean,
  maxBufferBytes = DEFAULT_MAX_SERIALIZE_BUFFER_BYTES,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>> {
  if (!enabled) {
    yield* items;
    return;
  }

  let current: number | undefined;
  let buffered: AnthropicMessagesStreamEventEx[] = [];
  let bufferedBytes = 0;

  for await (const item of items) {
    if (!item.ok) {
      buffered = [];
      bufferedBytes = 0;
      yield item;
      return;
    }

    const work: Array<{ readonly events: readonly AnthropicMessagesStreamEventEx[]; cursor: number }> = [
      { events: [item.value], cursor: 0 },
    ];
    while (work.length > 0) {
      const batch = work.at(-1)!;
      if (batch.cursor === batch.events.length) {
        work.pop();
        continue;
      }
      const next = batch.events[batch.cursor++]!;
      if (next.type === 'error') {
        buffered = [];
        bufferedBytes = 0;
        yield { ok: true, value: next };
        return;
      }
      const descriptor = describeAnthropicEvent(next);
      if (
        current !== undefined
        && ((descriptor !== undefined && descriptor.index !== current) || (descriptor === undefined && buffered.length > 0))
      ) {
        bufferedBytes += estimateJsonValueBytes(next, maxBufferBytes - bufferedBytes + 1);
        if (bufferedBytes > maxBufferBytes) {
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error('Anthropic Messages stream item serialization buffer exceeded maximum size.'),
            },
          };
          return;
        }
        buffered.push(next);
        continue;
      }

      if (descriptor?.kind === 'start') current = descriptor.index;
      yield { ok: true, value: next };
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
        cause: new Error('Cannot serialize an interleaved stream whose active item never closed'),
      },
    };
  }
};
