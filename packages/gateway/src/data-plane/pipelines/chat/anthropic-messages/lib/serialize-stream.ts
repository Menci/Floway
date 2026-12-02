import {
  serializeInterleavedEventStream,
  type InterleavedItemEvent,
} from '../../common/lib/serialize-stream.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { FlagId } from '@floway-dev/upstream';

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

const describeAnthropicEvent = (event: AnthropicMessagesStreamEventEx): InterleavedItemEvent | undefined => {
  if (event.type === 'content_block_start') return { index: event.index, kind: 'start' };
  if (event.type === 'content_block_delta') return { index: event.index, kind: 'delta' };
  if (event.type === 'content_block_stop') return { index: event.index, kind: 'end' };
  return undefined;
};

export const serializeAnthropicMessagesEventStream = async function* (
  items: AsyncIterable<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>>,
  enabled: boolean,
  maxBufferBytes?: number,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>> {
  if (!enabled) {
    yield* items;
    return;
  }

  yield* serializeInterleavedEventStream(items, {
    describe: describeAnthropicEvent,
    isTerminalError: event => event.type === 'error',
    ...(maxBufferBytes !== undefined ? { maxBufferBytes } : {}),
    bufferOverflowMessage: 'Anthropic Messages stream item serialization buffer exceeded maximum size.',
    unclosedItemMessage: 'Cannot serialize an interleaved stream whose active item never closed',
  });
};
