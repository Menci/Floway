import {
  ok,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type FlagId,
  type StreamWrapperScope,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const shouldSerializeStreamItems = (
  flags: readonly FlagId[],
  protocol: 'anthropicMessages' | 'openaiResponses',
  userAgent: string | null,
): boolean => {
  if (hasFlag(flags, 'serialize-stream-items')) return true;
  if (protocol !== 'anthropicMessages' || userAgent === null) return false;
  // These versions keep convenience-event state on the latest block rather than the delta's owner.
  // https://github.com/vercel/ai/blob/2136151c3c249b86191bbbb7e7655d23df8947a2/packages/anthropic/src/anthropic-language-model.ts#L2732-L2747
  // https://github.com/vercel/ai/blob/2136151c3c249b86191bbbb7e7655d23df8947a2/packages/anthropic/src/anthropic-provider.ts#L161-L168
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/lib/MessageStream.ts#L459-L509
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/client.ts#L978-L980
  return /(?:^|\s)ai-sdk-anthropic\/4\.0\.71(?:\s|$)/.test(userAgent)
    || /(?:^|\s)Anthropic\/JS 0\.131\.0(?:\s|$)/.test(userAgent);
};

interface ItemEvent {
  readonly index: number;
  readonly kind: 'start' | 'delta' | 'end';
}

const serializeManagedStreamItems = <T>(
  scope: StreamWrapperScope,
  source: ManagedStream<T, UpstreamStreamError>,
  describe: (event: T) => ItemEvent | undefined,
  isError: (event: T) => boolean,
  mapOut?: (event: T, sequence: number) => T,
): ManagedStream<T, UpstreamStreamError> =>
  scope.wrapStream(source, cursor => (async function* (): AsyncGenerator<Result<T, UpstreamStreamError>> {
    let current: number | undefined;
    let buffered: T[] = [];
    let sequence = 0;
    const emit = (event: T): Result<T, UpstreamStreamError> => {
      const mapped = mapOut === undefined ? event : mapOut(event, sequence);
      sequence += 1;
      return ok(mapped);
    };
    let terminated = false;
    try {
      for await (const item of cursor) {
        if (!item.ok) {
          buffered = [];
          if (!terminated) yield item;
          while (!(await cursor.next()).done) {
            // Drain to native EOF so egress metering/performance settle cleanly.
          }
          return;
        }
        if (terminated) continue;
        const work = [{ events: [item.value], pos: 0 }];
        while (work.length > 0) {
          const batch = work.at(-1)!;
          if (batch.pos === batch.events.length) {
            work.pop();
            continue;
          }
          const next = batch.events[batch.pos++]!;
          if (isError(next)) {
            buffered = [];
            terminated = true;
            yield emit(next);
            break;
          }
          const described = describe(next);
          if (current !== undefined && ((described !== undefined && described.index !== current) || (described === undefined && buffered.length > 0))) {
            buffered.push(next);
            continue;
          }
          if (described?.kind === 'start') current = described.index;
          yield emit(next);
          if (described?.kind === 'end') {
            current = undefined;
            if (buffered.length > 0) {
              work.push({ events: buffered, pos: 0 });
              buffered = [];
            }
          }
        }
      }
      if (!terminated && buffered.length > 0) {
        throw new Error('Cannot serialize an interleaved stream whose active item never closed');
      }
    } finally {
      cursor.discard();
    }
  })());

export const serializeAnthropicMessagesStream = (
  scope: StreamWrapperScope,
  source: ManagedStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>,
  enabled: boolean,
): ManagedStream<AnthropicMessagesStreamEventEx, UpstreamStreamError> => (enabled
  ? serializeManagedStreamItems(
      scope,
      source,
      event => {
        if (event.type === 'content_block_start') return { index: event.index, kind: 'start' };
        if (event.type === 'content_block_delta') return { index: event.index, kind: 'delta' };
        if (event.type === 'content_block_stop') return { index: event.index, kind: 'end' };
        return undefined;
      },
      event => event.type === 'error',
    )
  : source);

export const serializeOpenAIResponsesStream = (
  scope: StreamWrapperScope,
  source: ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError>,
  enabled: boolean,
): ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError> => (enabled
  ? serializeManagedStreamItems(
      scope,
      source,
      event => {
        if (!('output_index' in event)) return undefined;
        return {
          index: event.output_index,
          kind: event.type === 'response.output_item.added'
            ? 'start'
            : event.type === 'response.output_item.done'
              ? 'end'
              : 'delta',
        };
      },
      event => event.type === 'error' || event.type === 'response.failed',
      (event, sequence) => (event.sequence_number === sequence ? event : { ...event, sequence_number: sequence }),
    )
  : source);
