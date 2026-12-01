import { chatFactsFor } from '../../common/facts.ts';
import { applyRulesToUpstreamGeminiGenerateContent } from '../../common/lib/alias-rules.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

export const applyGeminiGenerateContentAliasRules = defineStage({
  name: 'geminiGenerateContent.apply-alias-rules',
  through: {
    request: {
      needs: {
        payload: required<GeminiGenerateContentPayload>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: { payload: required<GeminiGenerateContentPayload>() },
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
      payload: applyRulesToUpstreamGeminiGenerateContent(facts.payload, facts.aliasRules),
    });
  },
});
