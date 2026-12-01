import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { wrapOpenAIResponsesClientOutputStream } from '../lib/client-output.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const openAIResponsesHttpClientOutput = defineStage({
  name: 'openaiResponses.client-output',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<ChatDelivery>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { input: _input, ...resourceRequest } = facts.payload;
    const storePreference = resourceRequest.store ?? undefined;
    const { createdAt } = facts.delivery;
    if (createdAt === undefined) throw new TypeError('OpenAI Responses delivery requires createdAt');

    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = wrapOpenAIResponsesClientOutputStream(
      answer.outcome.stream,
      scope,
      resourceRequest,
      createdAt,
      storePreference,
      undefined,
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
