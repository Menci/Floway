import { expect, test } from 'vitest';

import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { iterate } from '../shared/iterables.ts';
import { expectTrip } from '../trip.ts';
import { reassembleGeminiGenerateContentEvents } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsAssistantDeltaEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { routeGeminiGenerateContentViaOpenAIChatCompletions } from '@floway-dev/translate';

const upstream = async function* (): AsyncGenerator<OpenAIChatCompletionsStreamEvent> {
  yield {
    id: 'chat', model: 'm', object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'secret' } as OpenAIChatCompletionsAssistantDeltaEx, finish_reason: null }],
  };
  yield {
    id: 'chat', model: 'm', object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }],
  };
};

test('includeThoughts controls only visible plaintext', async () => {
  const options = { sidecarCodec: createTestSidecarCodec() };
  const runs = await Promise.all([false, true].map(async includeThoughts => {
    const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions({
      model: 'm', contents: [{ role: 'user', parts: [{ text: 'question' }] }],
      generationConfig: { thinkingConfig: { includeThoughts } },
    }, options));
    const events = [];
    for await (const event of trip.events(upstream())) events.push(event);
    const result = await reassembleGeminiGenerateContentEvents(iterate(events));
    const content = result.candidates?.[0]?.content;
    if (content === undefined) throw new Error('Expected translated Gemini content.');
    return { includeThoughts, target: trip.target, events, content };
  }));

  expect(runs[0].target).toEqual(runs[1].target);
  expect(JSON.stringify(runs[0].events)).not.toContain('secret');
  expect(JSON.stringify(runs[1].events)).toContain('secret');
  for (const run of runs) {
    expect(run.content.parts?.some(part => part.thoughtSignature !== undefined)).toBe(true);
    const replay = expectTrip(await routeGeminiGenerateContentViaOpenAIChatCompletions({ model: 'm', contents: [run.content] }, options));
    expect(replay.target.messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'answer', reasoning_content: 'secret' }));
  }
});
