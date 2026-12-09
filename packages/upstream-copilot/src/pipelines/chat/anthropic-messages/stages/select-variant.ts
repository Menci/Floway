import { CONTEXT_1M_BETA } from '../../../../model-selection.ts';
import { rawModelFor } from '../../../../models.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesSelectVariantStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:select-variant',
  request: {
    needs: {
      model: required,
      payload: required,
      anthropicBeta: required,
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
    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: req.payload.output_config?.effort ?? undefined,
      fast: req.payload.speed === 'fast',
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

export const copilotAnthropicMessagesCountTokensSelectVariantStage: Step<
  UpstreamRequest<'anthropicMessagesCountTokens'>,
  UpstreamResponse<'anthropicMessagesCountTokens'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'copilot:anthropic-messages-count-tokens:select-variant',
  request: {
    needs: {
      model: required,
      payload: required,
      anthropicBeta: required,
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
    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: req.payload.output_config?.effort ?? undefined,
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
