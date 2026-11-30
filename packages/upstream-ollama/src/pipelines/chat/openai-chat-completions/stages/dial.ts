import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeStream, formatOpenAIError } from '../../../common/lib/response.ts';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';

const { defineStage } = ollamaFactsFor<'openaiChatCompletions'>();

export const dialOpenAIChatCompletions = defineStage({
  name: 'ollama.openaiChatCompletions.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiChatCompletions'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiChatCompletions'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiChatCompletions,
      { ...payload, model: rest.model.upstreamModelId, stream: true },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeStream(answer.http, failure, scope, formatOpenAIError, decodeOpenAIChatCompletionsStream);
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
