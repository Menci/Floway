import { gatewayFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

const { defineStage } = gatewayFactsFor<'openaiCompletions'>();

// Force `stream_options.include_usage` upstream so metering observes the usage
// chunk; the encoder above filters it back out when the client did not opt in.
export const includeOpenAICompletionsUsage = defineStage({
  name: 'openaiCompletions.include-usage',
  through: {
    request: {
      needs: {
        payload: required<OpenAICompletionsPayload>(),
      },
      provides: {
        payload: required<OpenAICompletionsPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const request = facts.payload;
    if (request.stream !== true) return await scope.next(facts);
    const options = isJsonObject(request.stream_options) ? request.stream_options : {};
    return await scope.next({
      ...facts,
      payload: {
        ...request,
        stream_options: { ...options, include_usage: true },
      },
    });
  },
});
