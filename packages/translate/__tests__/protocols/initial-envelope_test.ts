import { expect, test } from 'vitest';

import { buildSourceEventsFor, emptyPayload, pairs } from '../composition/helpers.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

test.each([
  ['ChatCompletions', (events: AsyncIterable<OpenAIResponsesStreamEventEx>) => buildSourceEventsFor(pairs.chatToResponses[0], pairs.chatToResponses[1], emptyPayload.chat, { sidecarCodec: createTestSidecarCodec() }, events)],
  ['Messages', (events: AsyncIterable<OpenAIResponsesStreamEventEx>) => buildSourceEventsFor(pairs.messagesToResponses[0], pairs.messagesToResponses[1], emptyPayload.messages, { sidecarCodec: createTestSidecarCodec() }, events)],
] as const)('%s returns its initial envelope before pulling beyond Responses creation', async (protocol, convert) => {
  const response = { id: 'resp_initial', object: 'response', model: 'served', created_at: 7, status: 'in_progress', output: [], usage: null, service_tier: 'fast', error: null, incomplete_details: null };
  let reached!: () => void;
  let release!: () => void;
  const atGate = new Promise<'pull'>(resolve => { reached = () => resolve('pull'); });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const source = async function* (): AsyncGenerator<OpenAIResponsesStreamEventEx> {
    yield { type: 'response.created', response } as OpenAIResponsesStreamEventEx;
    reached();
    await gate;
    yield { type: 'response.in_progress', response } as OpenAIResponsesStreamEventEx;
    yield { type: 'response.completed', response: { ...response, status: 'completed' } } as OpenAIResponsesStreamEventEx;
  };
  const stream = convert(source())[Symbol.asyncIterator]();
  const pending = stream.next();
  const first = await Promise.race([pending.then(() => 'event' as const), atGate]);
  release();
  const initial = await pending;
  const events: any[] = [];
  if (!initial.done) events.push(initial.value);
  for (;;) {
    const result = await stream.next();
    if (result.done) break;
    events.push(result.value);
  }
  expect(first).toBe('event');
  if (protocol === 'ChatCompletions') {
    expect(initial.value).toMatchObject({ id: 'resp_initial', model: 'served', created: 7, service_tier: 'fast', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    expect(events.filter(event => event.choices?.some((choice: any) => choice.delta?.role === 'assistant'))).toHaveLength(1);
  } else {
    expect(initial.value).toMatchObject({ type: 'message_start', message: { id: 'resp_initial', model: 'served', role: 'assistant', content: [], usage: { input_tokens: 0, output_tokens: 0, speed: 'fast' } } });
    expect(events.filter(event => event.type === 'message_start')).toHaveLength(1);
  }
});
