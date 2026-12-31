import { CONTEXT_1M_BETA } from '../../../../model-selection.ts';
import { selectCopilotVariantModel } from '../../../common/stages/select-variant.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream';

const createAnthropicSelectVariantStage = (name: string, allowFast: boolean) =>
  defineStep({
    name,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<AnthropicMessagesPayload<TextValue>>(),
        anthropicBeta: required<readonly string[]>(),
      },
      provides: { model: required<UpstreamModel>() },
    },
    execute: async (req, scope) => await scope.next({
      ...req,
      model: selectCopilotVariantModel(req.model, 'anthropicMessages', {
        context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
        reasoningEffort: req.payload.output_config?.effort ?? undefined,
        ...(allowFast ? { fast: req.payload.speed === 'fast' } : {}),
      }),
    }),
  });

export const copilotAnthropicMessagesSelectVariantStage = createAnthropicSelectVariantStage(
  'copilot:anthropic-messages:select-variant',
  true,
);

export const copilotAnthropicMessagesCountTokensSelectVariantStage = createAnthropicSelectVariantStage(
  'copilot:anthropic-messages-count-tokens:select-variant',
  false,
);
