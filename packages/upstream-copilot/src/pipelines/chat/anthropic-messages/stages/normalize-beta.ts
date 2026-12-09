import { normalizeCopilotAnthropicBeta } from '../lib/headers.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

// Filters caller `anthropicBeta` tokens to Copilot's accepted subset and pairs
// thinking / context-management flags before `attachAnthropicBetaHeaderStage`
// writes the outbound header.
export const copilotAnthropicMessagesNormalizeBetaStage = defineStep({
  name: 'copilot:anthropic-messages:normalize-beta',
  request: {
    needs: {
      payload: required<AnthropicMessagesPayload>(),
      anthropicBeta: required<readonly string[]>(),
    },
    provides: {
      anthropicBeta: required<readonly string[]>(),
    },
  },
  execute: async (req, scope) =>
    await scope.next({
      ...req,
      anthropicBeta: normalizeCopilotAnthropicBeta(req.anthropicBeta, req.payload),
    }),
});
