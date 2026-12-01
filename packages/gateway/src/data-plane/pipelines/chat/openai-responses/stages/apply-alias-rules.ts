import { chatFactsFor } from '../../common/facts.ts';
import { applyRulesToUpstreamOpenAIResponses } from '../../common/lib/alias-rules.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const applyOpenAIResponsesAliasRules = defineStage({
  name: 'openaiResponses.apply-alias-rules',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    if (facts.aliasRules === undefined) return await scope.next(facts);
    const payload = applyRulesToUpstreamOpenAIResponses(facts.payload, facts.aliasRules);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});
