import { required, transform } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamModelSnapshot, type UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiResponses'>();

export const normalizeAzureOpenAIResponsesVendors = defineStage({
  name: 'azure.openaiResponses.normalize-vendors',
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
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request(facts) {
      const { enabledFlags } = facts.model;
      const { reasoning, ...rest } = facts.payload;
      if (reasoning?.effort !== 'none') return facts;
      // https://api-docs.deepseek.com/guides/thinking_mode
      if (enabledFlags.includes('vendor-deepseek')) {
        const payload = { ...rest, thinking: { type: 'disabled' } };
        return { ...facts, payload };
      }
      // https://www.alibabacloud.com/help/en/model-studio/deep-thinking
      if (enabledFlags.includes('vendor-qwen')) {
        const payload = { ...rest, enable_thinking: false };
        return { ...facts, payload };
      }
      return facts;
    },
  })),
});
