import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

// Qwen uses a vendor reasoning field to disable thinking.
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
const space = copilotFactsFor<'openaiChatCompletions'>();

export const normalizeQwen = space.defineStage({
  name: 'copilot.openaiChatCompletions.normalizeQwen',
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
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    if (!facts.model.enabledFlags.includes('vendor-qwen') || payload.reasoning_effort !== 'none') {
      return await scope.next(facts);
    }
    const { reasoning_effort: _reasoning, ...rest } = payload;
    const updated: OpenAIChatCompletionsPayloadEx & { enable_thinking: false } = { ...rest, enable_thinking: false };
    return await scope.next({ ...facts, payload: updated });
  },
});
