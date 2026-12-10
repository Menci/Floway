import { normalizeAssistantInputText } from '../lib/items.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const normalizeOpenAIResponsesAssistantInputStage = defineStep({
  name: 'gateway:openai-responses:normalize-assistant-input',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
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
