import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeJson, decodeResult, decodeStream, formatOpenAIError } from '../../../common/lib/response.ts';
import { decodeOpenAICompletionsResult, decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';

const { defineStage } = ollamaFactsFor<'openaiCompletions'>();

export const dialOpenAICompletions = defineStage({
  name: 'ollama.openaiCompletions.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiCompletions'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiCompletions'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const wantsStream = payload.stream === true;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiCompletions,
      { ...payload, model: rest.model.upstreamModelId },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = wantsStream
      ? await decodeStream(answer.http, failure, scope, formatOpenAIError, decodeOpenAICompletionsStream)
      : await decodeResult(answer.http, failure, scope, formatOpenAIError, bytes => decodeJson(bytes, decodeOpenAICompletionsResult));
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
