import type { AnthropicMessagesStreamEventEx } from './index.ts';
import { ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE } from './to-result.ts';
import {
  decodeSseEvents,
  protocolDecodeError,
  protocolSseError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';

const requiredObjects = new Map([
  ['message_start', 'message'],
  ['content_block_start', 'content_block'],
  ['content_block_delta', 'delta'],
  ['message_delta', 'delta'],
]);

export const decodeAnthropicMessagesStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<AnthropicMessagesStreamEventEx, TransportError> {
  for await (const item of decodeSseEvents<AnthropicMessagesStreamEventEx, TransportError>(body, {
    protocol: 'Anthropic Messages',
    malformedJsonEventName: 'message',
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data: rawEvent, eventName } = item.value;
    const rawWire = rawEvent as JsonObject;
    const event = rawWire.type === undefined && eventName !== undefined && eventName.length > 0
      ? ({ ...rawWire, type: eventName } as AnthropicMessagesStreamEventEx & JsonObject)
      : rawEvent;
    if (event.type === 'error' || eventName === 'error') {
      yield protocolSseError('Anthropic Messages', event, eventName);
      return;
    }
    if (typeof event.type !== 'string' || event.type.length === 0) {
      yield protocolDecodeError('Expected an Anthropic Messages SSE event type', event.type, event, eventName);
      return;
    }
    const field = requiredObjects.get(event.type);
    if (field !== undefined && !isJsonObject(event[field])) {
      yield protocolDecodeError(`Expected Anthropic Messages SSE ${event.type}.${field} to be an object`, event[field], event, eventName);
      return;
    }
    yield { ok: true, value: event };
    if (event.type === 'message_stop') return;
  }
  yield protocolDecodeError(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
};
