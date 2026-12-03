import { gatewayOperationFacts } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { UpstreamPayload } from '@floway-dev/upstream';

// For streaming `/v1/completions` requests, force `stream_options.include_usage`
// on upstream so metering observes token counts; client visibility is controlled
// by `delivery.includeUsageChunk` during SSE encoding.
export const shapeOpenAICompletionsStage = gatewayOperationFacts<'openaiCompletions'>().defineStage({
  name: 'shape:openai-completions',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiCompletions'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiCompletions'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    if (facts.payload.stream !== true) {
      return await scope.next(facts);
    }
    const existingStreamOptions = isJsonObject(facts.payload.stream_options)
      ? facts.payload.stream_options
      : {};
    return await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        stream_options: {
          ...existingStreamOptions,
          include_usage: true,
        },
      },
    });
  },
});
