import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

// Strip gateway-only `store` and `stream` before native compact dispatch.
export const stripOpenAIResponsesCompactRequestFlagsStage = defineStep({
  name: 'gateway:openai-responses-compact:strip-request-flags',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    if (!('store' in req.payload) && !('stream' in req.payload)) {
      return await scope.next(req);
    }
    const { store: _store, stream: _stream, ...payload } = req.payload;
    return await scope.next({
      ...req,
      payload,
    });
  },
});
