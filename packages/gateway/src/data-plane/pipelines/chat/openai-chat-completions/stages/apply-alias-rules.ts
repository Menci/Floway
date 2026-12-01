import { chatFactsFor } from '../../common/facts.ts';
import { applyRulesToUpstreamOpenAIChatCompletions } from '../../common/lib/alias-rules.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export const applyOpenAIChatCompletionsAliasRules = defineStage({
  name: 'openaiChatCompletions.apply-alias-rules',
  through: {
    request: {
      needs: {
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: { payload: required<OpenAIChatCompletionsPayloadEx>() },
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
      payload: applyRulesToUpstreamOpenAIChatCompletions(facts.payload, facts.aliasRules),
    });
  },
});
