import { disableOpenAIResponsesReasoningOnForcedToolChoice } from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

export const disableOpenAIResponsesReasoningOnForcedToolChoiceStage = defineStep({
  name: 'gateway:openai-responses:disable-reasoning-on-forced-tool-choice',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    const payload = disableOpenAIResponsesReasoningOnForcedToolChoice(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
