import { test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/chat/common/whitespace-overflow.ts';
import { abortOnToolArgumentWhitespaceStage } from '../../../../src/pipelines/chat/openai-responses/stages/abort-on-tool-argument-whitespace.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { assertEquals } from '@floway-dev/test-utils';

const argsDelta = (outputIndex: number, delta: string): OpenAIResponsesStreamEventEx =>
  ({
    type: 'response.function_call_arguments.delta',
    item_id: `fc_${outputIndex}`,
    output_index: outputIndex,
    delta,
  }) as OpenAIResponsesStreamEventEx;

test('aborts and emits an error event and discards upstream reader when whitespace exceeds the threshold', async () => {
  const wsDelta = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1);
  let tailDrained = false;

  const { events } = await runCopilotStage({
    op: 'openaiResponses',
    stage: abortOnToolArgumentWhitespaceStage,
    payload: {
      model: 'test-model',
      input: [],
      instructions: null,
      temperature: 1,
      top_p: null,
      max_output_tokens: 32,
      tools: null,
      tool_choice: 'auto',
      metadata: null,
      stream: true,
      store: false,
      parallel_tool_calls: true,
    },
    streamEvents: () => (async function* () {
      try {
        yield { ok: true as const, value: argsDelta(0, wsDelta) };
        // Should not be observed: stage aborts on the first offending delta.
        yield { ok: true as const, value: argsDelta(0, '\n\n\n') };
      } finally {
        tailDrained = true;
      }
    })(),
  });

  assertEquals(events.length, 1);
  const first = events[0];
  if (!first?.ok) throw new Error('expected in-band error event');
  assertEquals(first.value.type, 'error');
  assertEquals(tailDrained, true);
});
