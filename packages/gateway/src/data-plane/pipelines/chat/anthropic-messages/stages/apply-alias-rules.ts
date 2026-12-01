import { chatFactsFor } from '../../common/facts.ts';
import { applyRulesToUpstreamAnthropicMessages } from '../../common/lib/alias-rules.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export const applyAnthropicMessagesAliasRules = defineStage({
  name: 'anthropicMessages.apply-alias-rules',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: { payload: required<AnthropicMessagesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    if (facts.aliasRules === undefined || Object.keys(facts.aliasRules).length === 0) {
      return scope.next(facts);
    }
    return scope.next({
      ...facts,
      payload: applyRulesToUpstreamAnthropicMessages(facts.payload, facts.aliasRules),
    });
  },
});
