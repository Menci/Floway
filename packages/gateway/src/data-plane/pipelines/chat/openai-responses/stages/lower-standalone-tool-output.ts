import { chatFactsFor } from '../../common/facts.ts';
import { openAIResponsesLocalError } from '../lib/errors.ts';
import { lowerOpenAIResponsesStandaloneOutputInput } from '../lib/items/standalone-tool-output-content.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { ChatTargetApi, UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const lowerOpenAIResponsesStandaloneToolOutput = defineStage({
  name: 'openaiResponses.lower-standalone-tool-output',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
  },
  async execute(facts, scope) {
    if (
      facts.target === 'openaiResponses'
      && !facts.model.enabledFlags.includes('openai-responses-standalone-tool-output-shim')
    ) {
      return await scope.next(facts);
    }
    const lowered = lowerOpenAIResponsesStandaloneOutputInput(facts.payload.input);
    if ('failure' in lowered) {
      return openAIResponsesLocalError(400, lowered.failure.message, { param: lowered.failure.param });
    }
    if (lowered.input === facts.payload.input) return await scope.next(facts);
    return await scope.next({ ...facts, payload: { ...facts.payload, input: lowered.input } });
  },
});
