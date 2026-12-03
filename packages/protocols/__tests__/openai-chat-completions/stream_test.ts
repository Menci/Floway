import { test } from 'vitest';

import { parseOpenAIChatCompletionsStream } from '../../src/openai-chat-completions/stream.ts';
import { sseFrame, sseFrameBody } from '../common/test-utils.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const collect = async <T>(events: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
};

test('parseOpenAIChatCompletionsStream rejects upstream OpenAI Chat Completions SSE error payloads', async () => {
  await assertRejects(
    async () => {
      await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
        sseFrame(
          JSON.stringify({
            error: {
              type: 'server_error',
              message: 'upstream chat failed',
            },
          }),
        ),
      )));
    },
    Error,
    'upstream chat failed',
  );
});

test('parseOpenAIChatCompletionsStream rejects string-valued SSE error payloads and ignores empty or null error fields', async () => {
  await assertRejects(
    async () => {
      await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
        sseFrame(JSON.stringify({ error: 'rate limit' })),
      )));
    },
    Error,
    'rate limit',
  );

  const frames = await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
    sseFrame(JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }], error: null })),
    sseFrame(JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }], error: '' })),
    sseFrame('[DONE]'),
  )));
  assertEquals(frames.length, 3);
  assertEquals(frames[2].type, 'done');
});
