import { test } from 'vitest';

import { buildSourceEventsFor, emptyPayload, pairs } from '../../composition/helpers.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import { structuredResponsesFixture } from '../openai-responses/fixtures.ts';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { type OpenAIResponsesResultEx, type OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { assertEquals } from '@floway-dev/test-utils';

const codec = createTestSidecarCodec();
const translate = (events: AsyncIterable<OpenAIResponsesStreamEventEx>) => buildSourceEventsFor(
  pairs.messagesToResponses[0], pairs.messagesToResponses[1], emptyPayload.messages, { sidecarCodec: codec }, events,
);

const makeResponse = (status: OpenAIResponsesResultEx['status']): OpenAIResponsesResultEx => ({
  id: 'resp_123',
  object: 'response',
  model: 'gpt-test',
  status,
  output: [
    {
      type: 'message',
      id: 'msg_123',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'hello', annotations: [] }],
    },
  ],
  error: null,
  incomplete_details: null,
  usage: {
    input_tokens: 3,
    output_tokens: 2,
    total_tokens: 5,
  },
});

const withSequence = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => ({ ...event, sequence_number: 0 });

test('translateToSourceEvents translates OpenAI Responses failed terminal to Anthropic Messages error', async () => {
  async function* stream() {
    yield withSequence({
      type: 'response.failed',
      response: {
        ...makeResponse('failed'),
        output: [],
        error: {
          type: 'server_error',
          code: 'server_error',
          message: 'upstream failed',
        },
      },
    });
    yield withSequence({
      type: 'response.completed',
      response: makeResponse('completed'),
    });
  }

  const events = [];

  for await (const event of translate(structuredResponsesFixture(stream()))) {
    events.push(event);
  }

  assertEquals(events, [
    {
      type: 'error',
      error: {
        type: 'api_error',
        message: 'upstream failed',
        provider_specific_fields: { code: 'server_error', type: 'server_error' },
      },
    } satisfies AnthropicMessagesStreamEventEx,
  ]);
});
