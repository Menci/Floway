import { gatewayOperationFacts, type SelectedCandidate } from '../../../common/facts.ts';
import { affinityIdentityForCandidate } from '../../common/lib/round-trip.ts';
import { wrapGeminiGenerateContentAffinityStream } from '../lib/affinity.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const geminiGenerateContentAffinityEgressStage = gatewayOperationFacts<'geminiGenerateContent'>().defineStage({
  name: 'affinity-egress:gemini-generate-content',
  through: {
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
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
      yield* wrapGeminiGenerateContentAffinityStream(cursor, {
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
