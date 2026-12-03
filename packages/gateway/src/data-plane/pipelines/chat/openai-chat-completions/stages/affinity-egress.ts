import { gatewayOperationFacts, type SelectedCandidate } from '../../../common/facts.ts';
import { affinityIdentityForCandidate } from '../../common/lib/round-trip.ts';
import { wrapOpenAIChatCompletionsAffinityStream } from '../lib/affinity.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openaiChatCompletionsAffinityEgressStage = gatewayOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'affinity-egress:openai-chat-completions',
  through: {
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream' || back.selectedCandidate === undefined) {
      return back;
    }

    const affinity = affinityIdentityForCandidate(back.selectedCandidate);
    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      yield* wrapOpenAIChatCompletionsAffinityStream(cursor, {
        codec: producer.services.affinityCodec,
        affinity,
      });
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
