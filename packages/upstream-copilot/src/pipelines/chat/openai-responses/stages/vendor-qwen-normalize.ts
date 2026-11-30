import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

// Qwen uses a vendor reasoning field to disable thinking.
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
const space = copilotFactsFor<'openaiResponses'>();

export const normalizeQwen = space.defineStage({
  name: 'copilot.openaiResponses.normalizeQwen',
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
  async execute(facts, scope) {
    const { payload } = facts;
    if (!facts.model.enabledFlags.includes('vendor-qwen') || payload.reasoning?.effort !== 'none') {
      return await scope.next(facts);
    }
    const { reasoning: _reasoning, ...rest } = payload;
    const updated: CanonicalOpenAIResponsesPayload & { enable_thinking: false } = {
      ...rest,
      enable_thinking: false,
    };
    return await scope.next({ ...facts, payload: updated });
  },
});
