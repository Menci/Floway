import { describe, expect, test } from 'vitest';

import {
  OPENAI_RESPONSES_REFRESH_GRANULARITY_MS,
  openaiResponsesStateCutoff,
} from '../../src/openai-responses/retention.ts';
import { SECONDS_PER_DAY } from '@floway-dev/gateway-contracts';

describe('OpenAI Responses retention', () => {
  test('gives quantized state one fixed day of expiration grace', () => {
    const now = Date.UTC(2026, 6, 24, 12);
    expect(openaiResponsesStateCutoff(now, 7 * SECONDS_PER_DAY))
      .toBe(now - 8 * OPENAI_RESPONSES_REFRESH_GRANULARITY_MS);
  });
});
