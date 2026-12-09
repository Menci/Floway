import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyRulesToOpenAIResponses } from '../../common/lib/alias-rules.ts';
import { optional, required } from '@floway-dev/pipeline';

export const applyAliasRulesStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:apply-alias-rules',
  request: {
    needs: {
      aliasRules: optional,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    if (req.aliasRules === undefined) return await scope.next(req);
    const updated = applyRulesToOpenAIResponses(req.payload, req.aliasRules);
    return await scope.next(updated === req.payload ? req : { ...req, payload: updated });
  },
});
