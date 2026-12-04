import {
  defineGatewayOpFacts,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
} from '../../common/facts.ts';
import { err, required, type Stage } from '@floway-dev/pipeline';
import type {
  UpstreamOp,
  UpstreamOutcome,
  UpstreamStreamError,
  UpstreamStreamEvent,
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
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices, 'through'> => {
  const space = defineGatewayOpFacts<Op>();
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

      const wrappedStream = scope.wrapStream(answer.outcome.stream, (cursor, producer) => (async function* () {
        const tracker = options.createTracker();
        for await (const item of cursor) {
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
          yield err({
            kind: 'incomplete',
            message: options.missingTerminalMessage,
          });
        }
      })());

      return {
        ...answer,
        outcome: { kind: 'stream', stream: wrappedStream } as UpstreamOutcome<Op>,
      };
    },
  });
};
