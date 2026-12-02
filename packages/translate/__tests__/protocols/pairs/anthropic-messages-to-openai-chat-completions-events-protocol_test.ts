import { test } from 'vitest';

import { buildSourceEventsFor, emptyPayload, pairs } from '../../composition/helpers.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';

const codec = createTestSidecarCodec();
const translate = (events: AsyncIterable<OpenAIChatCompletionsStreamEvent>) => buildSourceEventsFor(
  pairs.messagesToChat[0], pairs.messagesToChat[1], emptyPayload.messages, { sidecarCodec: codec }, events,
);

const drain = async <T>(events: AsyncIterable<T>): Promise<void> => {
  for await (const _event of events) {
    // Exhaust the stream so async translator errors surface to the caller.
  }
};

test('translateToSourceEvents accepts OpenAI Chat Completions streams ending at EOF', async () => {
  async function* stream() {
    yield {
      id: 'chatcmpl_truncated',
      object: 'chat.completion.chunk',
      created: 123,
      model: 'gpt-test',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: 'partial' },
          finish_reason: 'stop',
        },
      ],
    } satisfies OpenAIChatCompletionsStreamEvent;
  }

  await drain(translate(stream()));
});
