import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamModelSnapshot, type UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiResponses'>();

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeQwen = defineStage({
  name: 'custom.openaiResponses.normalizeQwen',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponses'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiResponses'>>(),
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
      if (!facts.model.enabledFlags.includes('vendor-qwen') || facts.payload.reasoning?.effort !== 'none') return facts;
      const { reasoning: _reasoning, ...rest } = facts.payload;
      const wire = { ...rest, enable_thinking: false };
      return { ...facts, payload: wire };
    },
  })),
});
