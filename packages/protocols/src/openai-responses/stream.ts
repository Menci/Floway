import {
  isOpenAIResponsesTerminalEvent,
  type OpenAIResponsesResultEx,
  openaiResponsesResultToEvents,
  type OpenAIResponsesStreamEventEx,
} from './index.ts';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from './reassemble.ts';
import {
  decodeSseEvents,
  protocolDecodeError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';

// Lifecycle wrappers, resource terminals, and error notifications carry no
// content deltas. Unknown event types count as structured content so a new
// delta event type never triggers fast-path synthesis.
const isStructuredOpenAIResponsesEvent = (event: OpenAIResponsesStreamEventEx): boolean =>
  event.type !== 'response.queued'
  && event.type !== 'response.created'
  && event.type !== 'response.in_progress'
  && event.type !== 'response.completed'
  && event.type !== 'response.incomplete'
  && event.type !== 'response.failed'
  && event.type !== 'error';

const projectSseJsonEvent = (event: OpenAIResponsesStreamEventEx, eventName: string | undefined): OpenAIResponsesStreamEventEx => {
  if (typeof event.type === 'string' && event.type.length > 0) return event;
  if (eventName && eventName.length > 0) return { ...event, type: eventName } as OpenAIResponsesStreamEventEx;
  return event;
};

// Per OpenAI Responses spec every stream event carries a monotonic
// `sequence_number`, but probes / fast-path completions on Copilot omit it
// on the wire. This decoder fills in the missing values with a per-stream
// counter so downstream consumers can always rely on the field being present
// and increasing. When upstream does provide a number we adopt it and advance
// the counter past it, so synthesized fill-ins continue the same sequence
// rather than resetting to 0.
const sequencer = () => {
  let next = 0;
  const stamp = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    if (typeof event.sequence_number === 'number') {
      if (event.sequence_number >= next) next = event.sequence_number + 1;
      return event;
    }
    return { ...event, sequence_number: next++ };
  };
  const stampNext = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => ({
    ...event,
    sequence_number: next++,
  });
  return { stamp, stampNext };
};

// Some OpenAI Responses upstreams (notably Copilot for short prompts) take a
// "fast-path": they only emit `response.created` / `response.in_progress` and
// a terminal `response.completed` / `response.incomplete`, skipping every
// content-bearing structured event. Expanding the terminal in place via
// `openaiResponsesResultToEvents` presents one canonical event sequence.
const normalizeEvents = () => {
  let sawStructured = false;
  const sentWrapperTypes = new Set<OpenAIResponsesStreamEventEx['type']>();
  const { stamp, stampNext } = sequencer();

  const normalize = function* (data: OpenAIResponsesStreamEventEx, eventName: string | undefined) {
    // A keep-alive `ping` is neither a delta event nor a state-machine event,
    // so the OpenAI Responses event union admits no such member. Drop it before
    // projecting into a typed event; an upstream carries the name either in the
    // JSON body or only in the SSE `event:` header.
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L459
    if (((data as { type?: string }).type ?? eventName) === 'ping') return;

    const event = projectSseJsonEvent(data, eventName);
    const structured = isStructuredOpenAIResponsesEvent(event);
    const terminal = isOpenAIResponsesTerminalEvent(event);

    if (!sawStructured && terminal && !structured && 'response' in event) {
      // Fast-path: terminal arrived before any content-bearing structured
      // event. Keep already-sent wrappers and synthesize only the missing
      // item/content events plus terminal, re-stamped monotonically.
      for (const expanded of openaiResponsesResultToEvents(
        (event as { response: OpenAIResponsesResultEx }).response,
        { terminal: event.type as 'response.completed' | 'response.incomplete' },
      )) {
        if (sentWrapperTypes.has(expanded.event.type)) continue;
        yield stampNext(expanded.event);
      }
      sawStructured = true;
      return;
    }

    if (!sawStructured && structured) {
      sawStructured = true;
    }

    if (!sawStructured && (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress')) {
      sentWrapperTypes.add(event.type);
    }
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
      isJsonObject(part) && (
        part.type === 'output_text'
          ? typeof part.text === 'string'
          : part.type === 'refusal'
            ? typeof part.refusal === 'string'
            : typeof part.type === 'string'
      ));
  case 'reasoning':
    return typeof record.id === 'string' && (record.summary == null || (Array.isArray(record.summary) && record.summary.every(part =>
      isJsonObject(part) && typeof part.text === 'string')));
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

export const decodeOpenAIResponsesStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<OpenAIResponsesStreamEventEx, TransportError> {
  const normalizer = normalizeEvents();
  let notification: { data: JsonObject; eventName?: string } | undefined;
  for await (const item of decodeSseEvents<OpenAIResponsesStreamEventEx, TransportError>(body, {
    protocol: 'OpenAI Responses',
    malformedJsonEventName: 'response',
    onDone: () => notification !== undefined,
  })) {
    if (!item.ok) {
      if (notification !== undefined) {
        yield responsesSseFailure({ notification: notification.data }, notification.eventName);
        return;
      }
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
    if (notification !== undefined) {
      if (type === 'ping') continue;
      if (type === 'response.failed') {
        const failed = wire.type === undefined ? { ...wire, type } : wire;
        yield responsesSseFailure({ notification: notification.data, failed }, eventName ?? notification.eventName);
        return;
      }
      yield responsesSseFailure({ notification: notification.data }, notification.eventName);
      return;
    }
    if (type === undefined) {
      yield protocolDecodeError('Expected an OpenAI Responses SSE event type', undefined, data, eventName);
      return;
    }
    if (type === 'error') {
      notification = { ...item.value, data: wire.type === undefined ? { ...wire, type } : wire };
      continue;
    }
    if (type === 'response.failed') {
      const failed = wire.type === undefined ? { ...wire, type } : wire;
      yield responsesSseFailure({ failed }, eventName);
      return;
    }
    let projected = projectSseJsonEvent(data, type);
    if (isOpenAIResponsesTerminalEvent(projected)) {
      const { response } = projected as { response?: unknown };
      const validOutputItem = normalizer.sawStructured ? isTerminalOutputItem : isExpandableOutputItem;
      if (!isJsonObject(response) || response.status === 'failed') {
        yield protocolDecodeError('Invalid terminal response resource in OpenAI Responses SSE', undefined, projected, eventName);
        return;
      }
      const normalizedResponse = response.output == null ? { ...response, output: [] } : response;
      if (!Array.isArray(normalizedResponse.output) || !normalizedResponse.output.every(validOutputItem)) {
        yield protocolDecodeError('Invalid terminal response resource in OpenAI Responses SSE', undefined, projected, eventName);
        return;
      }
      if (normalizedResponse !== response) {
        projected = { ...wire, type, response: normalizedResponse } as unknown as OpenAIResponsesStreamEventEx;
      }
    }
    const field = requiredObjects.get(type);
    if (field !== undefined && !isJsonObject(wire[field])) {
      yield protocolDecodeError(`Expected OpenAI Responses SSE ${type}.${field} to be an object`, wire[field], wire, eventName);
      return;
    }
    for (const event of normalizer.normalize(projected, eventName)) {
      yield { ok: true, value: event };
      if (isOpenAIResponsesTerminalEvent(event)) return;
    }
  }
  if (notification !== undefined) yield responsesSseFailure({ notification: notification.data }, notification.eventName);
  else yield protocolDecodeError(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
};
