import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeStream, formatOpenAIError } from '../../../common/lib/response.ts';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';

const { defineStage } = ollamaFactsFor<'openaiResponses'>();

export const dialOpenAIResponses = defineStage({
  name: 'ollama.openaiResponses.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiResponses'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiResponses'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiResponses,
      { ...payload, model: rest.model.upstreamModelId, stream: true },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeStream(answer.http, failure, scope, formatOpenAIError, decodeOpenAIResponsesStream);
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
