import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { required, transform } from '@floway-dev/pipeline';
import { ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS, type AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

// Claude Code sends both fields. Use the catalog limit when the caller
// omits max_tokens so the wire request stays within the model's limit.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L1301-L1314
export const backfillRequiredFields = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.backfill-required-fields',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<AnthropicMessagesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => {
      if (facts['claudeCode.shaped']) return facts;
      const { payload } = facts;
      return {
        ...facts,
        payload: {
          ...payload,
          max_tokens: payload.max_tokens ?? facts.model.limits.max_output_tokens ?? ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
          temperature: payload.temperature ?? 1,
        },
      };
    },
  })),
});
