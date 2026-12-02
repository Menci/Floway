import {
  decodeAnthropicMessagesStream,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  decodeOpenAIChatCompletionsStream,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  decodeOpenAIResponsesStream,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamStreamDecoder } from '@floway-dev/upstream';

const mapStreamDecoder = <Item>(
  decode: UpstreamStreamDecoder<Item>,
  map: (event: Item) => Item,
): UpstreamStreamDecoder<Item> => async function* (body) {
  for await (const frame of decode(body)) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    yield { ok: true, value: map(frame.value) };
  }
};

// In observed chat requests Kimi accepted priority without a response tier marker
// and rejected fast. Messages accepted fast without a usage speed marker. Expose
// the catalog lane selected by Floway when the upstream omits its marker.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export const decodeKimiCodeChatSpeedStream = (
  tier: 'priority' | 'default',
  options?: { readonly expectedChoices?: number },
): UpstreamStreamDecoder<OpenAIChatCompletionsStreamEvent> =>
  mapStreamDecoder(
    body => decodeOpenAIChatCompletionsStream(body, options),
    event => ({ ...event, service_tier: tier }),
  );

export const decodeKimiCodeResponsesSpeedStream = (
  tier: 'priority' | 'default',
): UpstreamStreamDecoder<OpenAIResponsesStreamEventEx> =>
  mapStreamDecoder(decodeOpenAIResponsesStream, event =>
    'response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event);

export const decodeKimiCodeMessagesSpeedStream = (
  speed: 'fast' | 'standard',
): UpstreamStreamDecoder<AnthropicMessagesStreamEventEx> =>
  mapStreamDecoder(decodeAnthropicMessagesStream, event => event.type === 'message_start'
    ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed } } }
    : event);

export const kimiCodeMessagesWireBody = (
  body: AnthropicMessagesPayload,
): AnthropicMessagesPayload | Omit<AnthropicMessagesPayload, 'speed'> => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};
