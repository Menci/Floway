import { test } from 'vitest';

import { stripImageGeneration } from '../../../../../src/pipelines/chat/openai-responses-compact/stages/strip-image-generation.ts';
import { inspectPipeline } from '../../../inspect.ts';
import { assert, assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

test('strips image_generation tools from compact additional_tools inputs', async () => {
  const ctx = await inspectPipeline(
    'openaiResponsesCompact',
    h => h.space.compose('test.responsesCompactStripImageGeneration', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, stripImageGeneration, h.injectCanary],
      ending: h.ending,
    }),
    {
      payload: {
        model: 'gpt-test',
        input: [{
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'image_generation' }, { type: 'function', name: 'keep', parameters: {} }],
        }],
      },
      model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }),
    },
  );
  const item = ctx.payload.input[0];
  assert(item?.type === 'additional_tools');
  assertEquals(item.tools, [{ type: 'function', name: 'keep', parameters: {} }]);
});
