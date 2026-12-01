import { expect, test } from 'vitest';

import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { expectTrip } from '../trip.ts';
import type { OpenAIChatCompletionsAssistantDeltaEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { toOpenAIResponsesInputItems, reassembleOpenAIResponsesEvents } from '@floway-dev/protocols/openai-responses';
import { routeOpenAIResponsesViaOpenAIChatCompletions } from '@floway-dev/translate';

const chunk = (delta: OpenAIChatCompletionsAssistantDeltaEx, finish_reason: 'stop' | null = null): OpenAIChatCompletionsStreamEvent => ({
  id: 'native', model: 'target', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
});

test('round-trips native Chat reasoning fragments through Responses without corrupting detail identity', async () => {
  const context = { sidecarCodec: createTestSidecarCodec() };
  const trip = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions({ model: 'source', stream: true, input: [{ role: 'user', content: 'question' }] }, context));
  const upstream = async function* (): AsyncGenerator<OpenAIChatCompletionsStreamEvent> {
    yield chunk({ role: 'assistant', reasoning_details: [{ type: 'reasoning.summary', summary: ' reading', id: 'summary', index: 0, format: 'openai-responses-v1' }] });
    yield chunk({ reasoning_details: [{ type: 'reasoning.summary', summary: ' it.', id: 'summary', index: 0, format: 'openai-responses-v1' }] });
    yield chunk({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'native-opaque-data', id: 'encrypted', index: 0, format: 'openai-responses-v1' }] });
    yield chunk({ content: 'answer', provider_specific_fields: { trace: 'native' } }, 'stop');
  };
  const result = await reassembleOpenAIResponsesEvents(trip.events(upstream()));
  const restored = expectTrip(await routeOpenAIResponsesViaOpenAIChatCompletions({ model: 'source', stream: true, input: toOpenAIResponsesInputItems(result.output) }, context));
  expect(restored.target.messages).toEqual([{
    role: 'assistant', content: 'answer', refusal: null, provider_specific_fields: { trace: 'native' },
    reasoning_details: [
      { type: 'reasoning.summary', summary: ' reading it.', id: 'summary', index: 0, format: 'openai-responses-v1' },
      { type: 'reasoning.encrypted', data: 'native-opaque-data', id: 'encrypted', index: 0, format: 'openai-responses-v1' },
    ],
  }]);
});
