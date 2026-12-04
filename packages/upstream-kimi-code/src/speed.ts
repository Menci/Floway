import { ok } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream, type AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { decodeOpenAIChatCompletionsStream, isOpenAIChatCompletionsErrorEvent, type OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAIResponsesStream, type OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { UpstreamStreamDecoder } from '@floway-dev/upstream';

const mapDecoder = <TEvent>(
  decoder: UpstreamStreamDecoder<TEvent>,
  map: (event: TEvent) => TEvent,
): UpstreamStreamDecoder<TEvent> => async function* (bytes, signal) {
  for await (const item of decoder(bytes, signal)) {
    if (!item.ok) {
      yield item;
      return;
    }
    yield ok(map(item.value));
  }
};

// In observed chat requests Kimi accepted priority without a response tier marker
// and rejected fast. Messages accepted fast without a usage speed marker. Expose
// the catalog lane selected by Floway when the upstream omits its marker.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export const kimiCodeChatSpeedDecoder = (
  tier: 'priority' | 'default',
  expectedChoices: number,
): UpstreamStreamDecoder<OpenAIChatCompletionsStreamEventEx> =>
  mapDecoder(
    (bytes, signal) => decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices }),
    event => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }),
  );

export const kimiCodeResponsesSpeedDecoder = (
  tier: 'priority' | 'default',
): UpstreamStreamDecoder<OpenAIResponsesStreamEventEx> =>
  mapDecoder(
    (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
    event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
  );

export const kimiCodeMessagesSpeedDecoder = (
  speed: 'fast' | 'standard',
): UpstreamStreamDecoder<AnthropicMessagesStreamEventEx> =>
  mapDecoder(
    (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
    event => (event.type === 'message_start'
      ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed } } }
      : event),
  );

export const kimiCodeMessagesWireBody = <T extends { readonly speed?: unknown }>(body: T): Omit<T, 'speed'> | T => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};
