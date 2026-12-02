import {
  serializeInterleavedEventStream,
  type InterleavedItemEvent,
} from '../../common/lib/serialize-stream.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result, StreamCursor } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { FlagId } from '@floway-dev/upstream';

export const shouldSerializeStreamItems = (flags: readonly FlagId[]): boolean =>
  flags.includes('serialize-stream-items');

const describeOpenAIResponsesItem = (event: OpenAIResponsesStreamEventEx): InterleavedItemEvent | undefined => {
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

export const serializeOpenAIResponsesEventStream = async function* (
  cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>,
  maxBufferedBytes?: number,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void, unknown> {
  let sequence = 0;

  yield* serializeInterleavedEventStream(cursor, {
    describe: describeOpenAIResponsesItem,
    isTerminalError: event => event.type === 'error' || event.type === 'response.failed',
    transform: event => {
      const out = event.sequence_number === sequence ? event : { ...event, sequence_number: sequence };
      sequence += 1;
      return out;
    },
    onEarlyStop: () => cursor.discard(),
    ...(maxBufferedBytes !== undefined ? { maxBufferBytes: maxBufferedBytes } : {}),
    bufferOverflowMessage: 'OpenAI Responses interleaved stream buffer exceeded maximum size.',
    unclosedItemMessage: 'Cannot serialize an interleaved OpenAI Responses stream whose active item never closed.',
  });
};
