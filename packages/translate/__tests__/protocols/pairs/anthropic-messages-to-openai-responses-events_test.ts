import { expect, test } from 'vitest';

import { buildSourceEventsFor, emptyPayload, pairs } from '../../composition/helpers.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import { testOutputTranslation } from '../fixtures.ts';
import {
  anthropicMessagesProtocolFrameToSSEFrame,
  decodeAnthropicMessagesStream,
  reassembleAnthropicMessagesEvents,
} from '@floway-dev/protocols/anthropic-messages';
import { eventFrame } from '@floway-dev/protocols/common';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import { routeAnthropicMessagesViaOpenAIResponses } from '@floway-dev/translate';

const sseBytes = async function* (text: string) {
  yield { ok: true as const, value: new TextEncoder().encode(text) };
};

const okEvents = async function* <T, E>(items: AsyncIterable<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }>) {
  for await (const item of items) {
    if (!item.ok) throw new Error(`Unexpected decode error: ${String(item.error)}`);
    yield item.value;
  }
};

testOutputTranslation('anthropic-messages', 'openai-responses', (events, codec) => {
  const [source, target] = pairs.messagesToResponses;
  return buildSourceEventsFor(source, target, emptyPayload.messages, { sidecarCodec: codec }, events);
});

test('Responses late fixed usage reaches the Messages client through full usage delta', async () => {
  const response = { id: 'resp_usage', model: 'gpt-test', object: 'response', output: [], error: null, incomplete_details: null };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress' } },
    { type: 'response.completed', response: { ...response, status: 'completed', service_tier: 'priority', usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } },
  ];
  const sourceSSE = events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('');
  const trip = await routeAnthropicMessagesViaOpenAIResponses({ model: 'gpt-test', max_tokens: 64, stream: true, messages: [] }, { sidecarCodec: createTestSidecarCodec() });
  if (trip.type === 'input-error') throw new Error(trip.message);
  let clientSSE = '';
  for await (const event of trip.events(okEvents(decodeOpenAIResponsesStream(sseBytes(sourceSSE))))) {
    const sse = anthropicMessagesProtocolFrameToSSEFrame(eventFrame(event));
    if (sse) clientSSE += `event: ${sse.event}\ndata: ${sse.data}\n\n`;
  }
  const result = await reassembleAnthropicMessagesEvents(okEvents(decodeAnthropicMessagesStream(sseBytes(clientSSE))));
  expect(result.usage.service_tier).toBe('priority');
  expect(result.usage.input_tokens).toBe(3);
  expect(result.usage.output_tokens).toBe(4);
});
