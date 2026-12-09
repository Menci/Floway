import { rawModelFor } from '../../../../models.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

// `service_tier` naming the accelerated lane selects `-fast` when available and
// falls back to the base variant otherwise, since Copilot reports the actually
// served tier on the response.
// https://github.com/openai/codex/issues/32191
export const copilotOpenAIResponsesSelectVariantStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'copilot:openai-responses:select-variant',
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
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      reasoningEffort: openaiResponsesReasoningEffort(req.payload),
      fast: isFastServiceTier(req.payload.service_tier),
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

export const copilotOpenAIResponsesCompactSelectVariantStage: Step<
  UpstreamRequest<'openaiResponsesCompact'>,
  UpstreamResponse<'openaiResponsesCompact'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponsesCompact.stage.step({
  name: 'copilot:openai-responses-compact:select-variant',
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
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      fast: isFastServiceTier(req.payload.service_tier),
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
