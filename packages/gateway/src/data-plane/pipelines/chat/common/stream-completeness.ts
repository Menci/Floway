import {
  defineGatewayOpSpace,
  type GatewayOpRequest,
  type GatewayOpResponse,
  type GatewayServices,
} from '../../common/space.ts';
import { err, required, transformStream, type Stage } from '@floway-dev/pipeline';
import {
  streamOutcome,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface StreamCompletenessTracker<TEvent> {
  observe(event: TEvent): void;
  isComplete(): boolean;
}

export interface StreamCompletenessStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly missingTerminalMessage: string;
  readonly createTracker: () => StreamCompletenessTracker<UpstreamStreamEvent<Op>>;
}

// Mounted inside egress below `computeUsage` and `measurePerformance` for
// protocols whose completion is signalled by in-stream terminal or wire-error
// events (Anthropic Messages, Gemini GenerateContent, OpenAI Responses).
export const createStreamCompletenessStage = <Op extends UpstreamOp>(
  options: StreamCompletenessStageOptions<Op>,
): Stage<GatewayOpRequest<Op>, GatewayOpResponse<Op>, GatewayServices> => {
  const space = defineGatewayOpSpace<Op>();
  const stageName = options.name ?? 'chat:stream-completeness';

  return space.defineStage({
    name: stageName,
    through: {
      response: {
        needs: { outcome: required },
        provides: { outcome: required },
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      if (answer.outcome.kind !== 'stream') return answer;

      const wrappedStream = transformStream(scope, answer.outcome.stream, (reader, producer) => (async function* () {
        const tracker = options.createTracker();
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          tracker.observe(item.value);
          yield item;
        }
        if (!tracker.isComplete()) {
          if (producer.signal.aborted) {
            const abortedErr: UpstreamStreamError = producer.signal.reason === undefined
              ? { kind: 'aborted' }
              : { kind: 'aborted', reason: producer.signal.reason };
            yield err(abortedErr);
            return;
          }
          const incompleteErr: UpstreamStreamError = {
            kind: 'incomplete',
            message: options.missingTerminalMessage,
          };
          yield err(incompleteErr);
        }
      })());

      return {
        ...answer,
        outcome: streamOutcome(wrappedStream) as UpstreamOutcome<Op>,
      };
    },
  });
};
