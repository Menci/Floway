import { gatewayCoreSpaces } from '../../../../common/index.ts';
import { applyRulesToGeminiGenerateContent } from '../../../common/index.ts';
import { optional, required } from '@floway-dev/pipeline';

export const shapeGeminiGenerateContentCountTokensEgressStage = gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:shape-egress',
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
    const payload = applyRulesToGeminiGenerateContent(req.payload, req.aliasRules);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
