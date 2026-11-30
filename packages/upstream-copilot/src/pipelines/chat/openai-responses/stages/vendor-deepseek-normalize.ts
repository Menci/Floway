import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

// DeepSeek uses a vendor reasoning field to disable thinking.
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
const space = copilotFactsFor<'openaiResponses'>();

export const normalizeDeepSeek = space.defineStage({
  name: 'copilot.openaiResponses.normalizeDeepSeek',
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
    if (!facts.model.enabledFlags.includes('vendor-deepseek') || payload.reasoning?.effort !== 'none') {
      return await scope.next(facts);
    }
    const { reasoning: _reasoning, ...rest } = payload;
    const updated: CanonicalOpenAIResponsesPayload & { thinking: { type: 'disabled' } } = {
      ...rest,
      thinking: { type: 'disabled' },
    };
    return await scope.next({ ...facts, payload: updated });
  },
});
