import { rawModelFor } from '../../../../models.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

const createOpenAIResponsesSelectVariantStage = (options: {
  readonly name: string;
  readonly useReasoningEffort: boolean;
}) =>
  defineStep({
    name: options.name,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      provides: {
        model: required<UpstreamModel>(),
      },
    },
    execute: async (req, scope) => {
      const originalModelId = req.model.upstreamModelId;
      const rawModel = rawModelFor(req.model, 'openaiResponses', {
        ...(options.useReasoningEffort ? { reasoningEffort: openaiResponsesReasoningEffort(req.payload) } : {}),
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

// `service_tier` naming the accelerated lane selects `-fast` when available and
// falls back to the base variant otherwise, since Copilot reports the actually
// served tier on the response.
// https://github.com/openai/codex/issues/32191
export const copilotOpenAIResponsesSelectVariantStage = createOpenAIResponsesSelectVariantStage({
  name: 'copilot:openai-responses:select-variant',
  useReasoningEffort: true,
});

export const copilotOpenAIResponsesCompactSelectVariantStage = createOpenAIResponsesSelectVariantStage({
  name: 'copilot:openai-responses-compact:select-variant',
  useReasoningEffort: false,
});
