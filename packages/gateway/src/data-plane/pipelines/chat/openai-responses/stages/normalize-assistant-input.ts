import { gatewayCoreSpaces } from '../../../common/space.ts';
import { normalizeAssistantInputText } from '../lib/items.ts';
import { required } from '@floway-dev/pipeline';

export const normalizeAssistantInputStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-assistant-input',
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
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    const needsModelUpdate = req.payload.model !== req.model.id;
    const payload = needsModelUpdate || normalizedInput !== req.payload.input
      ? { ...req.payload, model: req.model.id, input: normalizedInput }
      : req.payload;
    return await scope.next({ ...req, payload });
  },
});
