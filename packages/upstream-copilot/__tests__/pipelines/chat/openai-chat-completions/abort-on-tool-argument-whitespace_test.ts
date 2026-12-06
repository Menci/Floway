import { test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/chat/common/whitespace-overflow.ts';
import { abortOnToolArgumentWhitespaceStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/abort-on-tool-argument-whitespace.ts';
import { okEvents, runCopilotStage } from '../../stage-harness.ts';
import type { OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import { assert, assertEquals } from '@floway-dev/test-utils';

const baseChunk = (overrides: Partial<OpenAIChatCompletionsStreamEvent>): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'test-model',
  choices: [],
  ...overrides,
});

test('yields a terminal stream Err and discards the upstream reader when whitespace exceeds the threshold', async () => {
  const args = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1);
  let tailDrained = false;

  const { events } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: abortOnToolArgumentWhitespaceStage,
    payload: { model: 'test-model', messages: [] },
    streamEvents: () => (async function* () {
      try {
        yield {
          ok: true as const,
          value: baseChunk({
            id: 'chatcmpl_abort',
            model: 'gpt-test',
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'noop', arguments: args } }] },
                finish_reason: null,
              },
            ],
          }),
        };
        // Subsequent frames must not be delivered to the consumer.
        yield {
          ok: true as const,
          value: baseChunk({
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '\n\n\n' } }] }, finish_reason: null }],
          }),
        };
      } finally {
        tailDrained = true;
      }
    })(),
  });

  assertEquals(events.length, 1);
  const first = events[0];
  assert(first !== undefined && !first.ok, 'expected terminal stream Err');
  if (!first.ok) {
    assertEquals(first.error.kind, 'incomplete');
  }
  assertEquals(tailDrained, true);
});

test('tracks whitespace per tool-call index independently', async () => {
  // Two distinct tool calls in parallel; each near but below threshold.
  // Neither should trigger abort because the per-index counters are separate.
  const args = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE);
  const chunks: OpenAIChatCompletionsStreamEventEx[] = [
    baseChunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_a', type: 'function', function: { name: 'a', arguments: args } },
              { index: 1, id: 'call_b', type: 'function', function: { name: 'b', arguments: args } },
            ],
          },
          finish_reason: null,
        },
      ],
    }),
  ];

  const { events } = await runCopilotStage({
    op: 'openaiChatCompletions',
    stage: abortOnToolArgumentWhitespaceStage,
    payload: { model: 'test-model', messages: [] },
    streamEvents: okEvents(chunks),
  });

  assertEquals(events, okEvents(chunks));
});
