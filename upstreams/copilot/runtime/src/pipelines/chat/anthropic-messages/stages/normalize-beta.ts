import { normalizeCopilotAnthropicBeta } from '../lib/headers.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

// Filters caller `anthropicBeta` tokens to Copilot's accepted subset and pairs
// thinking / context-management flags before `attachAnthropicBetaHeaderStage`
// writes the outbound header.
export const copilotAnthropicMessagesNormalizeBetaStage = defineStep({
  name: 'copilot:normalize-anthropic-beta',
  request: {
    needs: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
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
