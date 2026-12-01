import { openaiChatCompletionsSpace } from '../lib/facts.ts';
import { required, transform } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = openaiChatCompletionsSpace;

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeQwen = defineStage({
  name: 'custom.openaiChatCompletions.normalizeQwen',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
    response: {
      needs: {},
      provides: {},
      consumes: [],
    },
  },
  execute: transform(() => ({
    request: facts => {
      if (!facts.model.enabledFlags.includes('vendor-qwen') || facts.payload.reasoning_effort !== 'none') return facts;
      const { reasoning_effort: _effort, ...rest } = facts.payload;
      const wire = { ...rest, enable_thinking: false };
      return { ...facts, payload: wire };
    },
  })),
});
