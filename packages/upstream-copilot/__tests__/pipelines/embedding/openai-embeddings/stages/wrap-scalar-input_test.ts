import { expect, test } from 'vitest';

import { wrapScalarInput } from '../../../../../src/pipelines/embedding/openai-embeddings/stages/wrap-scalar-input.ts';
import { inspectPipeline } from '../../../inspect.ts';
import { stubUpstreamModel } from '@floway-dev/test-utils';

test('wraps scalar string embedding input as a single-element array and leaves array input unchanged', async () => {
  const scalar = await inspectPipeline(
    'openaiEmbeddings',
    h => h.space.compose('test.wrapScalarInput.scalar', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, wrapScalarInput, h.injectCanary],
      ending: h.ending,
    }),
    {
      payload: { model: 'text-embedding-3-small', input: 'hello world' },
      model: stubUpstreamModel({ endpoints: { openaiEmbeddings: {} } }),
    },
  );
  expect(scalar.payload.input).toEqual(['hello world']);

  const arr = ['one', 'two'];
  const list = await inspectPipeline(
    'openaiEmbeddings',
    h => h.space.compose('test.wrapScalarInput.array', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, wrapScalarInput, h.injectCanary],
      ending: h.ending,
    }),
    {
      payload: { model: 'text-embedding-3-small', input: arr },
      model: stubUpstreamModel({ endpoints: { openaiEmbeddings: {} } }),
    },
  );
  expect(list.payload.input).toBe(arr);
});
