import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyDisableReasoningOnForcedToolChoice } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';

export const disableReasoningOnForcedToolChoiceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:disable-reasoning-on-forced-tool-choice',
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
    const payload = applyDisableReasoningOnForcedToolChoice(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
