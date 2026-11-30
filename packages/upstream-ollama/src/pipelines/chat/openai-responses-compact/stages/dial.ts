import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeJson, decodeResult, formatOpenAIError } from '../../../common/lib/response.ts';
import { decodeOpenAIResponsesCompactionResult, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';

const { defineStage } = ollamaFactsFor<'openaiResponsesCompact'>();

export const dialOpenAIResponsesCompact = defineStage({
  name: 'ollama.openaiResponsesCompact.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiResponsesCompact'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiResponsesCompact'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const body = { ...toCompactPayloadShape(payload), model: rest.model.upstreamModelId };
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiResponsesCompact,
      body,
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeResult(
      answer.http,
      failure,
      scope,
      formatOpenAIError,
      bytes => decodeJson(bytes, decodeOpenAIResponsesCompactionResult),
    );
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
