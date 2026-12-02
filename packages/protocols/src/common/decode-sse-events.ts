import { isJsonObject, type JsonObject } from './json.ts';
import { parseSseFrames } from './parse-sse.ts';
import type { Result } from '@floway-dev/pipeline';

export interface ProtocolDecodeError {
  readonly kind: 'protocol';
  readonly cause: unknown;
  readonly event?: JsonObject;
  readonly eventName?: string;
}

export type ProtocolStreamError<TransportError = unknown> = TransportError | ProtocolDecodeError;
export type ProtocolByteStream<TransportError = unknown> = AsyncIterable<Result<Uint8Array, TransportError>>;
export type ProtocolEventStream<Event, TransportError = unknown> = AsyncGenerator<Result<Event, ProtocolStreamError<TransportError>>, void, unknown>;

export interface SseWireEvent<Event> {
  readonly data: Event;
  readonly eventName?: string;
}

export const protocolDecodeError = (
  message: string,
  cause?: unknown,
  event?: JsonObject,
  eventName?: string,
): Result<never, ProtocolDecodeError> => ({
  ok: false,
  error: {
    kind: 'protocol',
    cause: cause === undefined ? new Error(message) : new Error(message, { cause }),
    ...(event === undefined ? {} : { event }),
    ...(eventName === undefined ? {} : { eventName }),
  },
});

export const protocolSseError = (
  protocol: string,
  event: JsonObject,
  eventName?: string,
): Result<never, ProtocolDecodeError> => {
  const details = isJsonObject(event.error) ? event.error : event;
  const message = typeof details.message === 'string' ? `: ${details.message}` : '';
  return protocolDecodeError(`Upstream ${protocol} SSE error${message}`, undefined, event, eventName);
};

export interface DecodeSseEventsOptions {
  readonly protocol: string;
  readonly malformedJsonEventName?: string;
  // Set only by protocols that treat an unframed bare JSON payload (such as
  // Gemini's trailing error body) as part of the stream; other protocols skip
  // unframed lines.
  readonly acceptRawFrame?: boolean;
  // Set only by protocols whose wire contract defines `data: [DONE]` as stream
  // completion. Non-`[DONE]` protocols ignore `data: [DONE]` unless `onDone`
  // explicitly returns `true`.
  readonly doneSentinel?: boolean;
  readonly onDone?: () => boolean | void;
}

export const decodeSseEvents = async function* <Event, TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
  options: DecodeSseEventsOptions,
): ProtocolEventStream<SseWireEvent<Event & JsonObject>, TransportError> {
  for await (const item of parseSseFrames(body)) {
    if (!item.ok) {
      yield item;
      return;
    }
    const frame = item.value;
    if (frame.type === 'sse-raw' && options.acceptRawFrame !== true) continue;
    const data = frame.data.trim();
    if (!data) continue;
    if (data === '[DONE]') {
      if (options.doneSentinel === true) {
        options.onDone?.();
        return;
      }
      if (options.onDone?.() === true) return;
      continue;
    }

    const eventName = frame.type === 'sse' ? frame.event : undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch (error) {
      const name = eventName ?? options.malformedJsonEventName;
      const eventContext = name ? ` for event "${name}"` : '';
      yield protocolDecodeError(`Malformed upstream ${options.protocol} SSE JSON${eventContext}: ${data}`, error, undefined, eventName);
      return;
    }

    if (!isJsonObject(parsed)) {
      const name = eventName ?? options.malformedJsonEventName;
      const description = name ? `event "${name}"` : 'event';
      yield protocolDecodeError(`Expected a JSON object in upstream ${options.protocol} SSE ${description}`, parsed, undefined, eventName);
      return;
    }

    yield {
      ok: true,
      value: {
        data: parsed as Event & JsonObject,
        ...(eventName === undefined ? {} : { eventName }),
      },
    };
  }
};

interface OpenAISseOptions {
  readonly doneSentinel?: boolean;
  readonly missingTerminalMessage?: string;
}

export const decodeOpenAISseWireEvents = async function* <Event, TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
  protocol: string,
  options: OpenAISseOptions = {},
): ProtocolEventStream<SseWireEvent<Event>, TransportError> {
  let completed = false;
  for await (const item of decodeSseEvents<Event, TransportError>(body, {
    protocol,
    ...(options.doneSentinel === true ? { doneSentinel: true, onDone: () => { completed = true; } } : {}),
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    if (eventName === 'error' || data.type === 'error' || isJsonObject(data.error)) {
      yield protocolSseError(protocol, data, eventName);
      return;
    }
    yield item;
  }
  if (options.missingTerminalMessage !== undefined && !completed) {
    yield protocolDecodeError(options.missingTerminalMessage);
  }
};
