import { expect, test } from 'vitest';

import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { guardToolArgumentWhitespace } from '../../../../../src/pipelines/chat/openai-responses/stages/guard-tool-argument-whitespace.ts';
import { inspectPipeline } from '../../../inspect.ts';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

const argsDelta = (outputIndex: number, delta: string): OpenAIResponsesStreamEventEx => ({
  type: 'response.function_call_arguments.delta',
  item_id: `fc_${outputIndex}`,
  output_index: outputIndex,
  delta,
}) as OpenAIResponsesStreamEventEx;

test('hands on a protocol failure when one output index exceeds the whitespace limit and drains upstream', async () => {
  const args = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE);
  const first = argsDelta(0, args);
  const second = argsDelta(1, args);
  let drained = false;
  const source = (async function* () {
    yield first;
    yield second;
    yield argsDelta(0, '\n');
    yield argsDelta(0, 'later');
    drained = true;
  })();
  const result = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesGuardToolWhitespace', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, guardToolArgumentWhitespace, h.injectCanary],
      ending: h.ending,
    }),
    { payload: { model: 'test-model', input: [] } },
    ({ stream }) => ({ kind: 'stream', stream: stream(source) }),
  );
  expect(result.items).toEqual([
    { ok: true, value: first },
    { ok: true, value: second },
    { ok: false, error: { kind: 'protocol', cause: expect.objectContaining({ message: expect.stringContaining('whitespace') }) } },
  ]);
  await expect.poll(() => drained).toBe(true);
});
