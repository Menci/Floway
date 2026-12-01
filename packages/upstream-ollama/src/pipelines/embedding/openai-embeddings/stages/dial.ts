import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeJson, decodeResult, formatOpenAIError } from '../../../common/lib/response.ts';
import type { Result } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';

const { defineStage } = ollamaFactsFor<'openaiEmbeddings'>();

const expectJsonObject = (value: unknown): Result<JsonObject, Error> =>
  isJsonObject(value)
    ? { ok: true, value }
    : { ok: false, error: new Error('Expected a JSON object in Ollama response') };

export const dialOpenAIEmbeddings = defineStage({
  name: 'ollama.openaiEmbeddings.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiEmbeddings'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiEmbeddings'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiEmbeddings,
      { ...payload, model: rest.model.upstreamModelId },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeResult(
      answer.http,
      failure,
      scope,
      formatOpenAIError,
      bytes => decodeJson(bytes, expectJsonObject),
    );
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
