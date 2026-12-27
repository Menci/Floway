import { createParser } from 'eventsource-parser';

import { type SseFrame, type SseRawFrame, type SseReadableFrame, sseFrame, sseRawFrame } from './sse.ts';
import { isJsonObject, parseJSONWithRawNumbers } from '@floway-dev/json-shared';

export type ParsedTargetStreamFrame<TEvent> =
  | { type: 'done' }
  | { type: 'sse-json'; data: TEvent; frame: SseFrame }
  // A payload the upstream wrote without SSE framing. Only a protocol that
  // expects one opts in via `onRawFrame`; the rest skip it, as they always
  // dropped such lines.
  | { type: 'sse-raw'; data: TEvent; frame: SseRawFrame };

export interface StreamOk<out T> {
  readonly ok: true;
  readonly value: T;
}

export interface StreamErr<out E> {
  readonly ok: false;
  readonly error: E;
}

export type StreamResult<T, E> = StreamOk<T> | StreamErr<E>;

export const streamOk = <T>(value: T): StreamOk<T> => ({ ok: true, value });

export const streamErr = <E>(error: E): StreamErr<E> => ({ ok: false, error });

export type ProtocolStreamError<TTransport = unknown> =
  | { readonly kind: 'transport'; readonly error: TTransport }
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'parse'; readonly message: string; readonly raw?: string; readonly cause?: unknown }
  | { readonly kind: 'incomplete'; readonly message: string };

export const abortedProtocolStreamError = (signal: AbortSignal): ProtocolStreamError<never> =>
  signal.reason === undefined
    ? { kind: 'aborted' }
    : { kind: 'aborted', reason: signal.reason };

export const decodeSSEFrames = async function* <TTransport = unknown>(
  bytes: AsyncIterable<StreamResult<Uint8Array, TTransport>>,
): AsyncGenerator<StreamResult<SseReadableFrame, TTransport>, void, void> {
  const decoder = new TextDecoder();
  let pendingFrames: SseReadableFrame[] = [];

  const parser = createParser({
    onEvent: event => {
      // `bare` marks a payload the SSE grammar never claimed — an unframed
      // body some upstreams write for a late error. Forwarding it as a raw
      // frame keeps the framing visible to callers that act on it.
      pendingFrames.push(event.bare === true ? sseRawFrame(event.data) : sseFrame(event.data, event.event));
    },
  });

  const takePendingFrames = (): SseReadableFrame[] => {
    const frames = pendingFrames;
    pendingFrames = [];
    return frames;
  };

  for await (const chunk of bytes) {
    if (!chunk.ok) {
      yield chunk;
      return;
    }

    parser.feed(decoder.decode(chunk.value, { stream: true }));

    for (const frame of takePendingFrames()) {
      yield streamOk(frame);
    }
  }

  const finalChunk = decoder.decode();
  if (finalChunk) parser.feed(finalChunk);
  // Preserve the contract that a final data line is consumable even when the
  // peer closes without writing the terminating blank line.
  parser.feed('\n\n');

  for (const frame of takePendingFrames()) {
    yield streamOk(frame);
  }
};

export interface DecodeTargetStreamFramesOptions {
  protocol: string;
  malformedJsonEventName?: string;
  onRawFrame?: boolean;
  signal?: AbortSignal | undefined;
  onSseFrame?: (frame: SseFrame) => void;
}

export const decodeTargetStreamFrames = async function* <TEvent, TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeTargetStreamFramesOptions,
): AsyncGenerator<StreamResult<ParsedTargetStreamFrame<TEvent>, ProtocolStreamError<TTransport>>, void, void> {
  const { signal } = options;
  if (signal?.aborted) {
    yield streamErr(abortedProtocolStreamError(signal));
    return;
  }

  for await (const item of frames) {
    if (!item.ok) {
      yield streamErr(signal?.aborted
        ? abortedProtocolStreamError(signal)
        : { kind: 'transport', error: item.error });
      return;
    }

    const frame = item.value;
    if (frame.type === 'sse') options.onSseFrame?.(frame);
    if (frame.type === 'sse-raw' && options.onRawFrame !== true) continue;

    const data = frame.data.trim();
    if (!data) continue;
    if (data === '[DONE]') {
      yield streamOk({ type: 'done' });
      continue;
    }

    const eventName = (frame.type === 'sse' ? frame.event : undefined) ?? options.malformedJsonEventName;
    const eventContext = eventName ? ` for event "${eventName}"` : '';

    let parsed: unknown;
    try {
      parsed = parseJSONWithRawNumbers(data);
    } catch (error) {
      if (signal?.aborted) {
        yield streamErr(abortedProtocolStreamError(signal));
        return;
      }
      yield streamErr({
        kind: 'parse',
        message: `Malformed upstream ${options.protocol} SSE JSON${eventContext}: ${data}`,
        raw: data,
        cause: error,
      });
      return;
    }

    if (!isJsonObject(parsed)) {
      if (signal?.aborted) {
        yield streamErr(abortedProtocolStreamError(signal));
        return;
      }
      yield streamErr({
        kind: 'parse',
        message: `Malformed upstream ${options.protocol} SSE JSON${eventContext}: expected JSON object`,
        raw: data,
      });
      return;
    }

    yield streamOk(frame.type === 'sse-raw'
      ? { type: 'sse-raw', data: parsed as TEvent, frame }
      : { type: 'sse-json', data: parsed as TEvent, frame });
  }
};
