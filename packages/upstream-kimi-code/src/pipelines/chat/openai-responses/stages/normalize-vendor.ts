import { kimiCodeFactsFor } from '../../../common/facts.ts';
import { required, transform } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = kimiCodeFactsFor<'openaiResponses'>();

export const normalizeOpenAIResponsesVendor = defineStage({
  name: 'kimi-code.openaiResponses.normalize-vendor',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => {
      const { model: { enabledFlags }, payload } = facts;
      if (payload.reasoning?.effort !== 'none') return facts;
      const { reasoning: _reasoning, ...rest } = payload;
      if (enabledFlags.includes('vendor-deepseek')) {
        // https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
        const wire = { ...rest, thinking: { type: 'disabled' } };
        return { ...facts, payload: wire };
      }
      if (enabledFlags.includes('vendor-qwen')) {
        // https://www.alibabacloud.com/help/en/model-studio/deep-thinking
        const wire = { ...rest, enable_thinking: false };
        return { ...facts, payload: wire };
      }
      return facts;
    },
  })),
});
