import { CLAUDE_CLI_VERSION } from '../../../../headers.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { buildBillingBlock, computeCcVersionFingerprint } from '../lib/system-blocks.ts';
import { required, transform } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

export const injectBillingBlock = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.inject-billing-block',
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
      // The fingerprint must reflect the post-hoist messages Anthropic receives.
      const fingerprint = computeCcVersionFingerprint(CLAUDE_CLI_VERSION, payload);
      const system = [buildBillingBlock(CLAUDE_CLI_VERSION, fingerprint)];
      return { ...facts, payload: { ...payload, system } };
    },
  })),
});
