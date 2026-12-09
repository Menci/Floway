import { gatewayCoreSpaces } from '../../../common/space.ts';
import { normalizeAssistantInputText } from '../lib/items.ts';
import { required } from '@floway-dev/pipeline';

export const normalizeAssistantInputStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-assistant-input',
  request: {
    needs: {
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    const payload = normalizedInput !== req.payload.input
      ? { ...req.payload, input: normalizedInput }
      : req.payload;
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
