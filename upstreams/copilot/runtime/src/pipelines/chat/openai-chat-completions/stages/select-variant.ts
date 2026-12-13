import { rawModelFor } from '../../../../models.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModel } from '@floway-dev/upstream';

const chatReasoningEffort = (body: OpenAIChatCompletionsPayloadEx<TextValue>): string | undefined =>
  body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : undefined;

// Resolves the `/chat/completions`-capable raw Copilot variant using reasoning
// effort hints only: Copilot accepts `service_tier` on `/chat/completions` and
// reports `service_tier: "default"`, keeping the base lane authoritative for
// billing accuracy.
export const copilotOpenAIChatCompletionsSelectVariantStage = defineStep({
  name: 'copilot:openai-chat-completions:select-variant',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
    },
    provides: {
      model: required<UpstreamModel>(),
    },
  },
  execute: async (req, scope) => {
    const originalModelId = req.model.upstreamModelId;
    const rawModel = rawModelFor(req.model, 'openaiChatCompletions', {
      reasoningEffort: chatReasoningEffort(req.payload),
    });
    const resolvedModel = rawModel.id === originalModelId
      ? req.model
      : { ...req.model, upstreamModelId: rawModel.id };

    return await scope.next({
      ...req,
      model: resolvedModel,
    });
  },
});
