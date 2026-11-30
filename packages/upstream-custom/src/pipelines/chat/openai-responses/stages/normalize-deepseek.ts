import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamModelSnapshot, type UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiResponses'>();

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
export const normalizeDeepSeek = defineStage({
  name: 'custom.openaiResponses.normalizeDeepSeek',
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
      if (!facts.model.enabledFlags.includes('vendor-deepseek') || facts.payload.reasoning?.effort !== 'none') return facts;
      const { reasoning: _reasoning, ...rest } = facts.payload;
      const wire = { ...rest, thinking: { type: 'disabled' } };
      return { ...facts, payload: wire };
    },
  })),
});
