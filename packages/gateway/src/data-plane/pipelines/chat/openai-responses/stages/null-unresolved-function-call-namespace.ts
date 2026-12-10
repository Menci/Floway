import { nullOpenAIResponsesUnresolvedFunctionCallNamespace } from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

export const nullOpenAIResponsesUnresolvedFunctionCallNamespaceStage = defineStep({
  name: 'gateway:openai-responses:null-unresolved-function-call-namespace',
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
    const payload = nullOpenAIResponsesUnresolvedFunctionCallNamespace(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
