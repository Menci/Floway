import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { hasFlag, type UpstreamModel } from '@floway-dev/upstream';

export const forceOpenAIResponsesStoreFalseStage = defineStep({
  name: 'gateway:openai-responses:force-store-false',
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
    if (!hasFlag(req.model, 'openai-responses-store-false')) return await scope.next(req);
    if (req.payload.store === false) return await scope.next(req);
    return await scope.next({
      ...req,
      payload: { ...req.payload, store: false },
    });
  },
});
