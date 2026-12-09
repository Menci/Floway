import { rawModelFor } from '../../../../models.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const chatReasoningEffort = (body: OpenAIChatCompletionsPayloadEx): string | undefined =>
  body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : undefined;

// Resolves the `/chat/completions`-capable raw Copilot variant using reasoning
// effort hints only: Copilot accepts `service_tier` on `/chat/completions` and
// reports `service_tier: "default"`, keeping the base lane authoritative for
// billing accuracy.
export const copilotOpenAIChatCompletionsSelectVariantStage: Step<
  UpstreamRequest<'openaiChatCompletions'>,
  UpstreamResponse<'openaiChatCompletions'>,
  UpstreamServices
> = upstreamOpSpaces.openaiChatCompletions.stage.step({
  name: 'copilot:openai-chat-completions:select-variant',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      model: required,
    },
  },
  response: {
    provides: {
      model: optional,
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

    const res = await scope.next({
      ...req,
      model: resolvedModel,
    });
    return rawModel.id === originalModelId ? res : { ...res, model: resolvedModel };
  },
});
