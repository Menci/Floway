import { gatewayOperationFacts } from '../../../common/facts.ts';
import type { StreamCompletenessValidator } from '../lib/stream-completeness.ts';
import type { HttpStreamError } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

export interface StreamCompletenessStageOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly createValidator: (payload: UpstreamPayload<Op>) => StreamCompletenessValidator<UpstreamStreamItem<Op>>;
}

// Validates that a streaming upstream response reached its protocol terminal
// condition before EOF. Mounted in egress below `computeUsage` and
// `measurePerformance` so truncated 2xx streams emit a terminal `Err` before
// metering rather than recording false success.
export const createStreamCompletenessStage = <Op extends UpstreamOperation>(
  options: StreamCompletenessStageOptions<Op>,
) => gatewayOperationFacts<Op>().defineStage({
  name: options.name ?? 'stream-completeness',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const validator = options.createValidator(facts.payload);
    const stream = scope.wrapStream<
      UpstreamStreamItem<Op>,
      ProtocolStreamError<HttpStreamError>,
      UpstreamStreamItem<Op>,
      ProtocolStreamError<HttpStreamError>
    >(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          validator.observe(item.value);
          yield item;
        }

        if (!validator.isComplete()) {
          yield {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error(validator.incompleteMessage),
            },
          };
        }
      } finally {
        cursor.discard();
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
