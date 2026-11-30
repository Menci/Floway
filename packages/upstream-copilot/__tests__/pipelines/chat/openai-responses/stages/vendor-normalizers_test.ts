import { describe, expect, test } from 'vitest';

import { normalizeDeepSeek } from '../../../../../src/pipelines/chat/openai-responses/stages/vendor-deepseek-normalize.ts';
import { normalizeQwen } from '../../../../../src/pipelines/chat/openai-responses/stages/vendor-qwen-normalize.ts';
import { inspectPipeline } from '../../../inspect.ts';
import { stubUpstreamModel } from '@floway-dev/test-utils';
import type { FlagId } from '@floway-dev/upstream';

const modelWithFlags = (...flags: FlagId[]) => stubUpstreamModel({
  endpoints: { openaiResponses: {} },
  enabledFlags: new Set(flags),
});

describe('Copilot Responses vendor normalizers', () => {
  test('normalizeDeepSeek maps reasoning.effort=none to thinking.disabled and leaves other efforts untouched', async () => {
    const disabled = await inspectPipeline(
      'openaiResponses',
      h => h.space.compose('test.responsesDeepseek.disabled', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'deepseek-r1', input: [], reasoning: { effort: 'none' } },
        model: modelWithFlags('vendor-deepseek'),
      },
    );
    expect(disabled.payload).toMatchObject({ thinking: { type: 'disabled' } });
    expect(disabled.payload).not.toHaveProperty('reasoning');

    const high = await inspectPipeline(
      'openaiResponses',
      h => h.space.compose('test.responsesDeepseek.high', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'deepseek-r1', input: [], reasoning: { effort: 'high' } },
        model: modelWithFlags('vendor-deepseek'),
      },
    );
    expect(high.payload.reasoning).toEqual({ effort: 'high' });
    expect(high.payload).not.toHaveProperty('thinking');
  });

  test('normalizeQwen maps reasoning.effort=none to enable_thinking=false and leaves other efforts untouched', async () => {
    const disabled = await inspectPipeline(
      'openaiResponses',
      h => h.space.compose('test.responsesQwen.disabled', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeQwen, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'qwen-3', input: [], reasoning: { effort: 'none' } },
        model: modelWithFlags('vendor-qwen'),
      },
    );
    expect(disabled.payload).toMatchObject({ enable_thinking: false });
    expect(disabled.payload).not.toHaveProperty('reasoning');

    const medium = await inspectPipeline(
      'openaiResponses',
      h => h.space.compose('test.responsesQwen.medium', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeQwen, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'qwen-3', input: [], reasoning: { effort: 'medium' } },
        model: modelWithFlags('vendor-qwen'),
      },
    );
    expect(medium.payload.reasoning).toEqual({ effort: 'medium' });
    expect(medium.payload).not.toHaveProperty('enable_thinking');
  });
});
