import { chatFactsFor } from '../../common/facts.ts';
import { serializeProtocolItems } from '../../common/lib/stream-compatibility.ts';
import { openAIResponsesFailureEvents } from '../lib/stream-error.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const serializeOpenAIResponsesItems = defineStage({
  name: 'openaiResponses.serialize-stream-items',
  through: {
    request: {
      needs: { model: required<UpstreamModelSnapshot>() },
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
    if (answer.outcome.kind !== 'stream' || !facts.model.enabledFlags.includes('serialize-stream-items')) {
      return answer;
    }

    const stream = scope.wrapStream(answer.outcome.stream, (source, producer) => {
      let sequence = 0;
      const project = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
        const sequenceNumber = sequence++;
        return event.sequence_number === sequenceNumber ? event : { ...event, sequence_number: sequenceNumber };
      };
      return serializeProtocolItems(
        source,
        producer,
        event => {
          if (!('output_index' in event)) return undefined;
          return {
            index: event.output_index,
            kind: event.type === 'response.output_item.added'
              ? 'start'
              : event.type === 'response.output_item.done'
                ? 'end'
                : 'delta',
          };
        },
        project,
        {
          isError: event => event.type === 'error' || event.type === 'response.failed',
          projectError: error => {
            if (error.kind !== 'protocol') return error;
            const { notification, failed } = openAIResponsesFailureEvents(error);
            if (notification === undefined && failed === undefined) return error;
            return {
              ...error,
              event: {
                ...error.event,
                ...(notification === undefined ? {} : { notification: project(notification) }),
                ...(failed === undefined ? {} : { failed: project(failed) }),
              },
            };
          },
        },
      );
    });

    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
