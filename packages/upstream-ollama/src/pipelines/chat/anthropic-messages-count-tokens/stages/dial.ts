import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaJsonRequest } from '../../../common/lib/request.ts';
import { decodeJson, decodeResult, formatAnthropicError } from '../../../common/lib/response.ts';
import { decodeAnthropicMessagesCountTokensResult } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamResult } from '@floway-dev/upstream';

const { defineStage } = ollamaFactsFor<'anthropicMessagesCountTokens'>();

export const dialAnthropicMessagesCountTokens = defineStage({
  name: 'ollama.anthropicMessagesCountTokens.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'anthropicMessagesCountTokens'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'anthropicMessagesCountTokens'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const request = buildOllamaJsonRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.anthropicMessagesCountTokens,
      { ...payload, model: rest.model.upstreamModelId },
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = await decodeResult<UpstreamResult<'anthropicMessagesCountTokens'>>(
      answer.http,
      failure,
      scope,
      formatAnthropicError,
      (bytes, { status }) => status === 204 || status === 205
        ? { ok: true, value: null }
        : decodeJson(bytes, decodeAnthropicMessagesCountTokensResult),
    );
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
