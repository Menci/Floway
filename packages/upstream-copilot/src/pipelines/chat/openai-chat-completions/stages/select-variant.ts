import { rawModelFor } from '../../../../models.ts';
import { copilotOpSpaces } from '../../../space.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const chatReasoningEffort = (body: OpenAIChatCompletionsPayloadEx): string | undefined =>
  body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : undefined;

const space = copilotOpSpaces.openaiChatCompletions;

export const selectVariantStage = space.stage.step({
  name: 'copilot:openai-chat-completions:select-variant',
  request: {
    needs: { model: required, payload: required },
    provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
  },
  response: {
    needs: { response: required },
    provides: { usageModelKey: optional },
  },
  execute: async (req, scope) => {
    // No accelerated-lane hint here on purpose. Copilot's /chat/completions
    // accepts `service_tier` only to ignore it, answering
    // `service_tier: "default"` even on a request that carried `priority`.
    // Selecting a `-fast` raw variant from this entry point would have GitHub
    // charge us the fast rates while the response reports the base tier, which
    // is the one combination our billing cannot see through.
    const rawModel = rawModelFor(req.model, 'openaiChatCompletions', {
      reasoningEffort: chatReasoningEffort(req.payload),
    });

    const res = await scope.next({
      ...req,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
    if (rawModel.id !== req.model.upstreamModelId && res.response.ok) {
      return { ...res, usageModelKey: rawModel.id };
    }
    return res;
  },
});
