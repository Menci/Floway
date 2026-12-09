import { normalizeCopilotAnthropicBeta } from '../lib/headers.ts';
import {
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Filters caller `anthropicBeta` tokens to Copilot's accepted subset and pairs
// thinking / context-management flags before `attachAnthropicBetaHeaderStages`
// writes the outbound header.
export const copilotAnthropicMessagesNormalizeBetaStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:normalize-beta',
  request: {
    needs: {
      payload: required,
      anthropicBeta: required,
    },
    provides: {
      anthropicBeta: required,
    },
  },
  execute: async (req, scope) =>
    await scope.next({
      ...req,
      anthropicBeta: normalizeCopilotAnthropicBeta(req.anthropicBeta, req.payload),
    }),
});

export const copilotAnthropicMessagesCountTokensNormalizeBetaStage: Step<
  UpstreamRequest<'anthropicMessagesCountTokens'>,
  UpstreamResponse<'anthropicMessagesCountTokens'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'copilot:anthropic-messages-count-tokens:normalize-beta',
  request: {
    needs: {
      payload: required,
      anthropicBeta: required,
    },
    provides: {
      anthropicBeta: required,
    },
  },
  execute: async (req, scope) =>
    await scope.next({
      ...req,
      anthropicBeta: normalizeCopilotAnthropicBeta(req.anthropicBeta, req.payload),
    }),
});
