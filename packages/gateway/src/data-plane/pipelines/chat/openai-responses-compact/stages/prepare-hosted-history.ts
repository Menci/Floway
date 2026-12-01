import { prepareOpenAIResponsesHostedHistory } from '../../openai-responses/stages/hosted-tools.ts';
import { compactGenerationPayload, openaiResponsesCompactSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const prepareOpenAIResponsesCompactHostedHistory = defineStage({
  name: 'openaiResponsesCompact.prepare-hosted-history',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
  },
  async execute(facts, scope) {
    const prepared = await prepareOpenAIResponsesHostedHistory(
      {
        payload: compactGenerationPayload(facts.payload),
        model: facts.model,
        target: 'openaiResponses',
      },
      scope,
    );
    if (prepared.kind === 'error') {
      return { http: prepared.http, outcome: prepared.outcome };
    }
    if (prepared.kind === 'unchanged') {
      return await scope.next(facts);
    }

    const payload: CanonicalOpenAIResponsesCompactPayload = {
      ...prepared.request,
      ...(facts.payload.prompt_cache_options === null ? { prompt_cache_options: null } : {}),
    };
    return await scope.next({ ...facts, payload });
  },
});
