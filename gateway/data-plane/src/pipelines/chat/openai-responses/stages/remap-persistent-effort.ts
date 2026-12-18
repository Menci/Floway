import { remapPersistentReasoningEffort } from '../lib/persistent-effort.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream';

export const remapOpenAIResponsesPersistentEffortStage = defineStep({
  name: 'gateway:openai-responses:remap-persistent-effort',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const payload = remapPersistentReasoningEffort(
      req.payload,
      req.upstream.kind,
      req.model,
    );
    if (payload === req.payload) {
      return await scope.next(req);
    }
    return await scope.next({ ...req, payload });
  },
});
