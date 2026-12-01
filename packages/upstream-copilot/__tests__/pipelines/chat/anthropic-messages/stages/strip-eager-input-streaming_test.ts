import { expect, test } from 'vitest';

import { stripEagerInputStreaming } from '../../../../../src/pipelines/chat/anthropic-messages/stages/strip-eager-input-streaming.ts';
import { inspectPipeline } from '../../../inspect.ts';
import { stubUpstreamModel } from '@floway-dev/test-utils';

test('strips eager_input_streaming from client tools while leaving other tool fields intact', async () => {
  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.stripEagerInputStreaming', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, stripEagerInputStreaming, h.injectCanary],
      ending: h.ending,
    }),
    {
      payload: {
        model: 'claude-test',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { name: 'read_file', description: 'Reads a file', input_schema: { type: 'object' }, eager_input_streaming: true },
          { name: 'unchanged', input_schema: { type: 'object' } },
        ],
      },
      model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
    },
  );

  expect(ctx.payload.tools).toEqual([
    { name: 'read_file', description: 'Reads a file', input_schema: { type: 'object' } },
    { name: 'unchanged', input_schema: { type: 'object' } },
  ]);
});
