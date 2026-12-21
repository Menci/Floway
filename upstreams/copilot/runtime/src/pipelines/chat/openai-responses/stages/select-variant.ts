import { rawModelFor } from '../../../../models.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction, UpstreamModel } from '@floway-dev/upstream';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload<TextValue>): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

// `service_tier` naming the accelerated lane selects `-fast` when available and
// falls back to the base variant otherwise, since Copilot reports the actually
// served tier on the response.
// https://github.com/openai/codex/issues/32191
export const copilotOpenAIResponsesSelectVariantStage = defineStep({
  name: 'copilot:openai-responses:select-variant',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      model: required<UpstreamModel>(),
    },
  },
  execute: async (req, scope) => {
    const originalModelId = req.model.upstreamModelId;
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      ...(req.action !== 'compact' ? { reasoningEffort: openaiResponsesReasoningEffort(req.payload) } : {}),
      fast: isFastServiceTier(req.payload.service_tier),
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
