import type { ManagedStream, ProducerScope, Result } from '@floway-dev/pipeline';
import type { FlagId, ProtocolStreamError } from '@floway-dev/upstream';

export interface ItemStreamDescriptor {
  readonly index: number;
  readonly kind: 'start' | 'delta' | 'end';
}

interface QueuedEvent<Event> {
  readonly event: Event;
  readonly bytes: number;
}

const MAX_INTERLEAVED_EVENTS = 4096;
const MAX_INTERLEAVED_BYTES = 64 * 1024 * 1024;
const utf8 = new TextEncoder();

export const shouldSerializeStreamItems = (
  flags: readonly FlagId[],
  protocol: 'anthropicMessages' | 'openaiResponses',
  userAgent: unknown,
): boolean => {
  if (flags.includes('serialize-stream-items')) return true;
  if (protocol !== 'anthropicMessages' || typeof userAgent !== 'string') return false;
  // These versions keep convenience-event state on the latest block rather than the delta's owner.
  // https://github.com/vercel/ai/blob/2136151c3c249b86191bbbb7e7655d23df8947a2/packages/anthropic/src/anthropic-language-model.ts#L2732-L2747
  // https://github.com/vercel/ai/blob/2136151c3c249b86191bbbb7e7655d23df8947a2/packages/anthropic/src/anthropic-provider.ts#L161-L168
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/lib/MessageStream.ts#L459-L509
  // https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/client.ts#L978-L980
  return /(?:^|\s)ai-sdk-anthropic\/4\.0\.71(?:\s|$)/.test(userAgent)
    || /(?:^|\s)Anthropic\/JS 0\.131\.0(?:\s|$)/.test(userAgent);
};

export const serializeProtocolItems = async function* <Event>(
  source: ManagedStream<Event, ProtocolStreamError>,
  producer: Pick<ProducerScope<object>, 'read'>,
  describe: (event: Event) => ItemStreamDescriptor | undefined,
  project: (event: Event) => Event,
  options?: {
    readonly isError?: (event: Event) => boolean;
    readonly projectError?: (error: ProtocolStreamError) => ProtocolStreamError;
  },
): AsyncGenerator<Result<Event, ProtocolStreamError>, void, unknown> {
  const cursor = producer.read(source);
  let active: number | undefined;
  let queued: QueuedEvent<Event>[] = [];
  let pendingCount = 0;
  let bytes = 0;

  for await (const item of cursor) {
    if (!item.ok) {
      yield options?.projectError === undefined
        ? item
        : { ok: false, error: options.projectError(item.error) };
      return;
    }

    if (options?.isError?.(item.value) === true) {
      queued = [];
      yield { ok: true, value: project(item.value) };
      cursor.discard();
      return;
    }

    // Replay a deferred batch only when its current item closes.
    const batches: { events: (QueuedEvent<Event> | undefined)[]; cursor: number }[] = [];
    let pending: QueuedEvent<Event> | undefined = { event: item.value, bytes: 0 };
    while (pending !== undefined) {
      const { event } = pending;
      const described = describe(event);
      const blocked = described === undefined ? queued.length > 0 : described.index !== active;
      if (active !== undefined && blocked) {
        const eventBytes = pending.bytes || utf8.encode(JSON.stringify(event)).byteLength;
        bytes += eventBytes;
        pendingCount += 1;
        if (pendingCount > MAX_INTERLEAVED_EVENTS || bytes > MAX_INTERLEAVED_BYTES) {
          cursor.discard();
          throw new RangeError(
            `Interleaved output exceeds ${MAX_INTERLEAVED_EVENTS} events or ${MAX_INTERLEAVED_BYTES} bytes`,
          );
        }
        queued.push({ event, bytes: eventBytes });
      } else {
        if (described?.kind === 'start') active = described.index;
        yield { ok: true, value: project(event) };
        if (described?.kind === 'end') {
          active = undefined;
          if (queued.length > 0) {
            batches.push({ events: queued, cursor: 0 });
            queued = [];
          }
        }
      }

      pending = undefined;
      while (batches.length > 0 && pending === undefined) {
        const batch = batches.at(-1)!;
        if (batch.cursor === batch.events.length) {
          batches.pop();
        } else {
          pending = batch.events[batch.cursor]!;
          batch.events[batch.cursor] = undefined;
          batch.cursor += 1;
          bytes -= pending.bytes;
          pendingCount -= 1;
        }
      }
    }
  }
  if (queued.length > 0) {
    throw new Error('Cannot serialize an interleaved stream whose active item never closed');
  }
};
