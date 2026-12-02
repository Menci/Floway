import { test } from 'vitest';

import { openAIResponsesChatImageCaps } from '../../../../src/pipelines/common/lib/image-size.ts';
import { fitWithin } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';

test('gpt-4o / gpt-4.1 use the 2048 box + 768 short edge', () => {
  for (const id of ['gpt-4o', 'gpt-4.1']) {
    assertEquals(fitWithin({ width: 4096, height: 2048 }, openAIResponsesChatImageCaps(id)), { width: 1536, height: 768 });
  }
});

test('gpt-5.5 and unknown models use the 2048 box + 2.56MP area cap', () => {
  for (const id of ['gpt-5.5', 'some-future-model']) {
    assertEquals(fitWithin({ width: 2000, height: 2000 }, openAIResponsesChatImageCaps(id)), { width: 1600, height: 1600 });
  }
});
