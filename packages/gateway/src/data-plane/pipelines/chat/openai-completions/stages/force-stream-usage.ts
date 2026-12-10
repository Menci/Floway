import { defineStep, required } from '@floway-dev/pipeline';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

// For streaming requests, force `stream_options.include_usage: true` upstream
// so billing always receives the usage chunk while preserving sibling keys;
// `encode-http` strips the usage-only chunk when the client omitted it.
export const forceOpenAICompletionsStreamUsageStage = defineStep({
  name: 'gateway:openai-completions:force-stream-usage',
  request: {
    needs: {
      payload: required<OpenAICompletionsPayload>(),
    },
    provides: {
      payload: required<OpenAICompletionsPayload>(),
    },
  },
  execute: async (req, scope) => {
    if (req.payload.stream !== true) {
      return await scope.next(req);
    }
    const streamOptions = req.payload.stream_options as Record<string, unknown> | null | undefined;
    if (streamOptions?.include_usage === true) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: {
        ...req.payload,
        stream_options: { ...(streamOptions ?? {}), include_usage: true },
      },
    });
  },
});
