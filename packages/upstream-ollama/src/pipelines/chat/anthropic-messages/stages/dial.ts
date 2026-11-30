import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeStream, formatAnthropicError } from '../../../common/lib/response.ts';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';

const { defineStage } = ollamaFactsFor<'anthropicMessages'>();

export const dialAnthropicMessages = defineStage({
  name: 'ollama.anthropicMessages.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'anthropicMessages'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'anthropicMessages'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.anthropicMessages,
      { ...payload, model: rest.model.upstreamModelId, stream: true },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeStream(answer.http, failure, scope, formatAnthropicError, decodeAnthropicMessagesStream);
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
