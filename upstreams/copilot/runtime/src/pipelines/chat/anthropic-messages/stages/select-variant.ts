import { CONTEXT_1M_BETA } from '../../../../model-selection.ts';
import { rawModelFor } from '../../../../models.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

const createAnthropicSelectVariantStage = (options: {
  readonly name: string;
  readonly allowFast: boolean;
}) =>
  defineStep({
    name: options.name,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<AnthropicMessagesPayload<TextValue>>(),
        anthropicBeta: required<readonly string[]>(),
      },
      provides: {
        model: required<UpstreamModel>(),
      },
    },
    execute: async (req, scope) => {
      const originalModelId = req.model.upstreamModelId;
      const rawModel = rawModelFor(req.model, 'anthropicMessages', {
        context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
        reasoningEffort: req.payload.output_config?.effort ?? undefined,
        ...(options.allowFast ? { fast: req.payload.speed === 'fast' } : {}),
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

export const copilotAnthropicMessagesSelectVariantStage = createAnthropicSelectVariantStage({
  name: 'copilot:anthropic-messages:select-variant',
  allowFast: true,
});

export const copilotAnthropicMessagesCountTokensSelectVariantStage = createAnthropicSelectVariantStage({
  name: 'copilot:anthropic-messages-count-tokens:select-variant',
  allowFast: false,
});
