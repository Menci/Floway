import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { hydrateOpenAIResponsesInput } from '../lib/items/hydrate.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const prepareOpenAIResponsesStatefulInput = defineStage({
  name: 'openaiResponses.hydrate-stateful-input',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<ChatDelivery>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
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
  execute(facts, scope) {
    const { createdAt } = facts.delivery;
    if (createdAt === undefined) throw new TypeError('OpenAI Responses delivery requires createdAt');
    const { payload: incomingPayload, ...rest } = facts;
    const store = scope.services.responsesStore(createdAt * 1000, incomingPayload.store ?? undefined);
    return hydrateOpenAIResponsesInput(incomingPayload, store).then(prepared =>
      prepared.ok ? scope.next({ ...rest, payload: prepared.payload }) : prepared.failure);
  },
});
