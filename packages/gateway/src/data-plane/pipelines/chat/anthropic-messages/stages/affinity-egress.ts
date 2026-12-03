import type { SelectedCandidate } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { affinityIdentityForCandidate } from '../../common/lib/round-trip.ts';
import { wrapAnthropicMessagesAffinityEgress } from '../lib/affinity.ts';
import {
  serializeAnthropicMessagesEventStream,
  shouldSerializeAnthropicStreamItems,
} from '../lib/serialize-stream.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const anthropicMessagesAffinityEgressStage = chatOperationFacts('anthropicMessages').defineStage({
  name: 'anthropic-messages:affinity-egress',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const selected = back.selectedCandidate;
    const enabledFlags = selected?.model.enabledFlags ?? [];
    const userAgent = getHeader(facts['http.headers'], 'user-agent');
    const serializeEnabled = shouldSerializeAnthropicStreamItems(enabledFlags, userAgent);

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        const serialized = serializeAnthropicMessagesEventStream(cursor, serializeEnabled);
        if (selected !== undefined) {
          yield* wrapAnthropicMessagesAffinityEgress(serialized, {
            codec: producer.services.affinityCodec,
            affinity: affinityIdentityForCandidate(selected),
          });
        } else {
          yield* serialized;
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
