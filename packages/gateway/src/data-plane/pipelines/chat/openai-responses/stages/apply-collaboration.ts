import { chatFactsFor } from '../../common/facts.ts';
import { mapProtocolEvents } from '../../common/lib/stream-transform.ts';
import { mapOpenAIResponsesFailedResource } from '../lib/errors.ts';
import { projectOpenAIResponsesCollaboration } from '../lib/items/collaboration.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const applyOpenAIResponsesCollaboration = defineStage({
  name: 'openaiResponses.apply-collaboration-namespace',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    if (!facts.model.enabledFlags.includes('openai-responses-collaboration-shim')) {
      return await scope.next(facts);
    }
    const projection = projectOpenAIResponsesCollaboration(facts.payload);
    if (projection === undefined) return await scope.next(facts);

    const { payload, restoreEvent } = projection;
    const answer = await scope.next({ ...facts, payload });
    if (answer.outcome.kind !== 'stream') return answer;

    const stream = scope.wrapStream(answer.outcome.stream, (source, producer) =>
      mapProtocolEvents(source, producer, restoreEvent, error => mapOpenAIResponsesFailedResource(error, restoreEvent)));
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
