import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyOpenAIResponsesRoleCompatibility } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const applyRoleCompatibilityStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:apply-role-compatibility',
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
    const payload = applyOpenAIResponsesRoleCompatibility(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
