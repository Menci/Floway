import { applyRulesToOpenAIResponses } from '../../common/index.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const applyOpenAIResponsesAliasRulesStage = defineStep({
  name: 'gateway:openai-responses:apply-alias-rules',
  request: {
    needs: {
      aliasRules: optional<AliasRules>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    if (req.aliasRules === undefined) return await scope.next(req);
    const updated = applyRulesToOpenAIResponses(req.payload, req.aliasRules);
    return await scope.next(updated === req.payload ? req : { ...req, payload: updated });
  },
});
