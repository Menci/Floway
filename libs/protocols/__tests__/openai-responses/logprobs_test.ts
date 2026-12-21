import { expect, test } from 'vitest';

import { eventFrame } from '../../src/common/index.ts';
import type { OpenAIResponsesOutputLogprobEx, OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx, OpenAIResponsesStreamLogprobEx } from '../../src/openai-responses/index.ts';
import { reassembleOpenAIResponsesEvents } from '../../src/openai-responses/reassemble.ts';
import { decodeOpenAIResponsesStream } from '../../src/openai-responses/stream.ts';
import { openaiResponsesProtocolFrameToSSEFrame } from '../../src/openai-responses/to-sse.ts';
import { formatSseFrames, sseFrames } from '../common/test-utils.ts';

const resultWithLogprobs = (logprobs: OpenAIResponsesOutputLogprobEx[]): OpenAIResponsesResultEx => ({
  id: 'response',
  object: 'response',
  model: 'model',
  status: 'completed',
  error: null,
  incomplete_details: null,
  output: [{
    type: 'message', id: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'answer', annotations: [], logprobs }],
  }],
});

const preserveLogprobs = async (logprobs: OpenAIResponsesOutputLogprobEx[]): Promise<void> => {
  const result = resultWithLogprobs(logprobs);
  const nativeEvents: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.output_text.delta', sequence_number: 0, item_id: 'message', output_index: 0, content_index: 0, delta: 'answer', logprobs },
    { type: 'response.output_text.done', sequence_number: 1, item_id: 'message', output_index: 0, content_index: 0, text: 'answer', logprobs },
    { type: 'response.completed', sequence_number: 2, response: result },
  ];
  const events: OpenAIResponsesStreamEventEx[] = [];
  for await (const item of decodeOpenAIResponsesStream(sseFrames(formatSseFrames(
    ...nativeEvents.map(event => openaiResponsesProtocolFrameToSSEFrame(eventFrame(event))),
  )))) {
    expect(item.ok).toBe(true);
    if (item.ok) events.push(item.value);
  }
  const spans = events.flatMap(event => event.type === 'response.output_text.delta' || event.type === 'response.output_text.done' ? [event.logprobs] : []);
  expect(spans).toEqual([logprobs, logprobs]);
  const restored = await reassembleOpenAIResponsesEvents((async function* () {
    for (const event of events) yield event;
  })());
  expect(restored).toEqual(result);
};

test('Responses compatibility streams preserve null and absent source byte metadata', async () => {
  const logprobs: OpenAIResponsesStreamLogprobEx[] = [
    { token: 'a', logprob: -1, bytes: null, top_logprobs: [{ token: 'b', logprob: -2, bytes: null }] },
    { token: 'c', logprob: -3, top_logprobs: [{ logprob: -4 }] },
  ];
  await preserveLogprobs(logprobs);
});
