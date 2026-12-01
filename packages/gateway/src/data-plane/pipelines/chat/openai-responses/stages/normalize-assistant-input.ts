import { chatFactsFor } from '../../common/facts.ts';
import { normalizeAssistantInputText } from '../lib/items/normalize-assistant-content.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const normalizeOpenAIResponsesAssistantInput = defineStage({
  name: 'openaiResponses.normalize-assistant-input',
  through: {
    request: {
      needs: { payload: required<CanonicalOpenAIResponsesPayload>() },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const input = normalizeAssistantInputText(facts.payload.input);
    if (input === facts.payload.input) return await scope.next(facts);
    return await scope.next({ ...facts, payload: { ...facts.payload, input } });
  },
});
