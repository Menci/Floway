import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { IDENTITY_BLOCK } from '../lib/system-blocks.ts';
import { required, transform } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

export const injectIdentityBlock = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.inject-identity-block',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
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
      if (!Array.isArray(payload.system)) throw new TypeError('Claude Code identity requires a system block array');
      return { ...facts, payload: { ...payload, system: [...payload.system, IDENTITY_BLOCK] } };
    },
  })),
});
