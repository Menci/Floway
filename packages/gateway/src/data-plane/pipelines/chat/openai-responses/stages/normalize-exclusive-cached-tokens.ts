import { chatFactsFor } from '../../common/facts.ts';
import { mapProtocolEvents } from '../../common/lib/stream-transform.ts';
import { mapOpenAIResponsesFailedResource } from '../lib/errors.ts';
import { normalizeOpenAIResponsesResourceUsage } from '../lib/usage.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const normalizeOpenAIResponsesExclusiveCachedTokens = defineStage({
  name: 'openaiResponses.normalize-exclusive-cached-tokens',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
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
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const declaredExclusive = facts.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.upstream.id}/${facts.model.id}`;
    const normalizeEvent = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
      if (!('response' in event)) return event;
      const response = normalizeOpenAIResponsesResourceUsage(event.response, declaredExclusive, identity);
      return response === event.response ? event : { ...event, response };
    };

    const stream = scope.wrapStream(answer.outcome.stream, (source, producer) =>
      mapProtocolEvents(source, producer, normalizeEvent, error => mapOpenAIResponsesFailedResource(error, normalizeEvent)));
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
