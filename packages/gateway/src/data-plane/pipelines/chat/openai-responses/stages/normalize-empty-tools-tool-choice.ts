import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyNormalizeEmptyToolsToolChoice } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const normalizeEmptyToolsToolChoiceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-empty-tools-tool-choice',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyNormalizeEmptyToolsToolChoice(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
