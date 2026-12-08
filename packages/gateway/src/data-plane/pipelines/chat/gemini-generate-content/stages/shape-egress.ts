import { gatewayCoreSpaces } from '../../../common/index.ts';
import { applyRulesToGeminiGenerateContent } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const shapeGeminiGenerateContentEgressStage = gatewayCoreSpaces.geminiGenerateContent.stage.step({
  name: 'gateway:gemini-generate-content:shape-egress',
  request: {
    needs: {
      candidate: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    if (req.candidate.rules === undefined) return await scope.next(req);
    const payload = applyRulesToGeminiGenerateContent(req.payload, req.candidate.rules);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
