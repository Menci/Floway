import { defineStep, required } from '@floway-dev/pipeline';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

// For streaming requests, force `stream_options.include_usage: true` upstream
// so billing always receives the usage chunk while preserving sibling keys;
// `encode-http` strips the usage-only chunk when the client omitted it.
export const forceOpenAICompletionsStreamUsageStage = defineStep({
  name: 'gateway:openai-completions:force-stream-usage',
  request: {
    needs: {
      stream: required<boolean>(),
      includeUsage: required<boolean>(),
      payload: required<OpenAICompletionsPayload>(),
    },
    consumes: ['stream', 'includeUsage'],
    provides: {
      payload: required<OpenAICompletionsPayload>(),
    },
  },
  execute: async (req, scope) => {
    const { stream, includeUsage, ...rest } = req;
    if (!stream || includeUsage) {
      return await scope.next(rest);
    }
    const streamOptions = rest.payload.stream_options as Record<string, unknown> | null | undefined;
    return await scope.next({
      ...rest,
      payload: {
        ...rest.payload,
        stream_options: { ...(streamOptions ?? {}), include_usage: true },
      },
    });
  },
});
