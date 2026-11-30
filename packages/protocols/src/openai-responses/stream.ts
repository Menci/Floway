import { isOpenAIResponsesTerminalEvent, type OpenAIResponsesResultEx, openaiResponsesResultToEvents, type OpenAIResponsesStreamEventEx } from './index.ts';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from './reassemble.ts';
import { decodeSseEvents, type ProtocolByteStream, type ProtocolEventStream } from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';
import { parseTargetStreamFrames, protocolDecodeError } from '../common/parse-events.ts';
import { parseSSEStream } from '../common/parse-sse.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '../common/sse.ts';

export interface ParseOpenAIResponsesStreamOptions {
  signal?: AbortSignal | undefined;
}

// Lifecycle wrappers, resource terminals, and error notifications carry no
// content deltas. Unknown event types count as structured content so a new
// content event cannot accidentally trigger duplicate fast-path expansion.
const isStructuredOpenAIResponsesEvent = (event: { type: string }): boolean =>
  event.type !== 'response.queued'
  && event.type !== 'response.created'
  && event.type !== 'response.in_progress'
  && event.type !== 'error'
  && !isOpenAIResponsesTerminalEvent(event as OpenAIResponsesStreamEventEx);

// Some OpenAI Responses upstreams emit the event type only via the SSE `event:`
// header and leave it off the JSON body; re-attach it so downstream sees a
// consistent shape.
const projectSseJsonEvent = (event: OpenAIResponsesStreamEventEx, eventName: string | undefined): OpenAIResponsesStreamEventEx =>
  eventName && !(event as { type?: string }).type ? ({ ...event, type: eventName } as OpenAIResponsesStreamEventEx) : event;

// Per OpenAI Responses spec every stream event carries a monotonic
// `sequence_number`, but probes / fast-path completions on Copilot omit it
// on the wire. This parser fills in the missing values with a per-stream
// counter so downstream consumers can always rely on the field being present
// and increasing. When upstream does provide a number we adopt it and advance
// the counter past it, so synthesized fill-ins continue the same sequence
// without colliding.
const sequencer = () => {
  let next = 0;
  const stampNext = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => ({ ...event, sequence_number: next++ });
  return {
    stampNext,
    stamp(event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx {
      if (event.sequence_number === undefined) return stampNext(event);
      if (event.sequence_number >= next) next = event.sequence_number + 1;
      return event;
    },
  };
};

// Some OpenAI Responses upstreams (notably Copilot for short prompts) take a
// "fast-path": they only emit `response.created` / `response.in_progress` and
// a terminal `response.completed` / `response.incomplete` / `response.failed`,
// skipping every content-bearing structured event. This parser expands the
// terminal in place via `openaiResponsesResultToEvents` so downstream consumers
// always observe one canonical full event sequence. Error notifications pass
// through before the terminal response and do not suppress its expansion.
const normalizeEvents = () => {
  let sawStructured = false;
  const sentWrapperTypes = new Set<OpenAIResponsesStreamEventEx['type']>();
  const { stamp, stampNext } = sequencer();

  const normalize = function* (data: OpenAIResponsesStreamEventEx, eventName: string | undefined) {
    // A keep-alive `ping` is neither a delta event nor a state-machine event,
    // so the OpenAI Responses event union admits no such member. Drop it off the raw
    // body, before the body is projected into a typed event, so the union
    // never has to name it; an upstream carries the name either in the JSON
    // body or only in the SSE `event:` header.
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L459
    if (((data as { type?: string }).type ?? eventName) === 'ping') return;

    const event = projectSseJsonEvent(data, eventName);
    const structured = isStructuredOpenAIResponsesEvent(event);
    const terminal = isOpenAIResponsesTerminalEvent(event);

    if (!sawStructured && terminal && !structured && 'response' in event) {
      // Fast-path: terminal arrived before any content-bearing structured
      // event. If wrappers were already sent downstream, keep them and
      // synthesize only the missing item/content events plus terminal.
      // `openaiResponsesResultToEvents` numbers from 0; re-stamp each frame
      // through the per-stream sequencer so they continue the same sequence.
      for (const expanded of openaiResponsesResultToEvents((event as { response: OpenAIResponsesResultEx }).response)) {
        if (sentWrapperTypes.has(expanded.event.type)) continue;
        yield stampNext(expanded.event);
      }
      sawStructured = true;
      return;
    }

    if (!sawStructured && structured) {
      sawStructured = true;
    }

    if (!sawStructured && (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress')) sentWrapperTypes.add(event.type);
    yield stamp(event);
  };

  return {
    normalize,
    get sawStructured() {
      return sawStructured;
    },
  };
};

const isTerminalOutputItem = (item: unknown): boolean =>
  isJsonObject(item) && typeof item.type === 'string';

const isExpandableOutputItem = (item: unknown): boolean => {
  if (!isTerminalOutputItem(item)) return false;
  const record = item as JsonObject;
  switch (record.type) {
  case 'message':
    return typeof record.id === 'string' && Array.isArray(record.content) && record.content.every(part =>
      isJsonObject(part) && (part.type === 'output_text' ? typeof part.text === 'string' : typeof part.refusal === 'string'));
  case 'reasoning':
    return typeof record.id === 'string' && Array.isArray(record.summary) && record.summary.every(part =>
      isJsonObject(part) && typeof part.text === 'string');
  case 'function_call':
    return typeof record.id === 'string' && typeof record.arguments === 'string';
  case 'custom_tool_call':
    return typeof record.id === 'string' && typeof record.input === 'string';
  case 'web_search_call':
  case 'image_generation_call':
    return typeof record.id === 'string';
  default:
    return true;
  }
};

export type OpenAIResponsesSseFailureEvent =
  | { notification: JsonObject; failed?: JsonObject }
  | { notification?: JsonObject; failed: JsonObject };

const responsesSseFailure = (event: OpenAIResponsesSseFailureEvent, eventName?: string) => {
  const resource = event.failed?.response;
  const failedError = isJsonObject(resource) && isJsonObject(resource.error) ? resource.error : undefined;
  const notificationError = isJsonObject(event.notification?.error) ? event.notification.error : event.notification;
  const message = failedError?.message ?? notificationError?.message;
  return protocolDecodeError(`Upstream OpenAI Responses SSE error${typeof message === 'string' ? `: ${message}` : ''}`, undefined, event, eventName);
};

const requiredObjects = new Map([
  ['response.queued', 'response'],
  ['response.created', 'response'],
  ['response.in_progress', 'response'],
  ['response.output_item.added', 'item'],
  ['response.output_item.done', 'item'],
  ['response.content_part.added', 'part'],
  ['response.content_part.done', 'part'],
  ['response.reasoning_summary_part.added', 'part'],
  ['response.reasoning_summary_part.done', 'part'],
]);

export const decodeOpenAIResponsesStream = async function* <Failure>(
  body: ProtocolByteStream<Failure>,
): ProtocolEventStream<OpenAIResponsesStreamEventEx, Failure> {
  const normalizer = normalizeEvents();
  let ended = false;
  let notification: { data: JsonObject; eventName?: string } | undefined;
  for await (const item of decodeSseEvents<OpenAIResponsesStreamEventEx, Failure>(body, {
    protocol: 'OpenAI Responses',
    malformedJsonEventName: 'response',
    ignoreEvents: () => ended,
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    const wire: JsonObject = data;
    const type = typeof wire.type === 'string'
      ? (wire.type.length > 0 ? wire.type : undefined)
      : wire.type === undefined
        ? (eventName !== undefined && eventName.length > 0 ? eventName : isJsonObject(wire.error) ? 'error' : undefined)
        : undefined;
    if (type === undefined) {
      yield protocolDecodeError('Expected an OpenAI Responses SSE event type', undefined, data, eventName);
      return;
    }
    if (type === 'error') {
      notification ??= { ...item.value, data: wire.type === undefined ? { ...wire, type } : wire };
      continue;
    }
    if (type === 'response.failed') {
      const failed = wire.type === undefined ? { ...wire, type } : wire;
      yield responsesSseFailure(notification === undefined ? { failed } : { notification: notification.data, failed }, eventName);
      return;
    }
    const projected = projectSseJsonEvent(data, type);
    if (isOpenAIResponsesTerminalEvent(projected)) {
      if (notification !== undefined) {
        yield responsesSseFailure({ notification: notification.data }, notification.eventName);
        return;
      }
      const { response } = projected as { response?: unknown };
      const validOutputItem = normalizer.sawStructured ? isTerminalOutputItem : isExpandableOutputItem;
      if (!isJsonObject(response) || !Array.isArray(response.output) || !response.output.every(validOutputItem)
        || (response.status !== 'completed' && response.status !== 'incomplete')) {
        yield protocolDecodeError('Invalid terminal response resource in OpenAI Responses SSE', undefined, projected, eventName);
        return;
      }
    }
    if (notification !== undefined) continue;
    const field = requiredObjects.get(type);
    if (field !== undefined && !isJsonObject(wire[field])) {
      yield protocolDecodeError(`Expected OpenAI Responses SSE ${type}.${field} to be an object`, wire[field], wire, eventName);
      return;
    }
    for (const event of normalizer.normalize(projected, eventName)) {
      ended ||= isOpenAIResponsesTerminalEvent(event);
      yield { ok: true, value: event };
    }
  }
  if (notification !== undefined) yield responsesSseFailure({ notification: notification.data }, notification.eventName);
  else if (!ended) yield protocolDecodeError(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
};

export const parseOpenAIResponsesStream = async function* (
  body: ReadableStream<Uint8Array>,
  options: ParseOpenAIResponsesStreamOptions = {},
): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
  const { normalize } = normalizeEvents();
  for await (const frame of parseTargetStreamFrames<OpenAIResponsesStreamEventEx>(parseSSEStream(body, options), {
    protocol: 'OpenAI Responses',
    malformedJsonEventName: 'response',
  })) {
    if (frame.type === 'done') {
      yield doneFrame();
      return;
    }
    const eventName = frame.frame.type === 'sse' ? frame.frame.event : undefined;
    for (const event of normalize(frame.data, eventName)) yield eventFrame(event);
  }
};
