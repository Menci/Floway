import { chatFactsFor } from '../../common/facts.ts';
import { affinityIdentityForCandidate } from '../../common/lib/affinity/selection.ts';
import { transformProtocolFrames } from '../../common/lib/stream-transform.ts';
import { wrapGeminiGenerateContentAffinityEgress } from '../lib/affinity/egress.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  UpstreamEvent,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

export const geminiGenerateContentAffinityOutput = defineStage({
  name: 'geminiGenerateContent.affinity-output',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'geminiGenerateContent'>>() },
      provides: { outcome: required<UpstreamOutcome<'geminiGenerateContent'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const affinity = affinityIdentityForCandidate({
      upstream: facts.upstream,
      model: facts.model,
      ...(facts.aliasRules !== undefined ? { rules: facts.aliasRules } : {}),
    });
    type Event = UpstreamEvent<'geminiGenerateContent'>;
    const stream = scope.wrapStream(
      answer.outcome.stream,
      (source, producer) => transformProtocolFrames<Event, Event>(
        source,
        producer,
        frames => wrapGeminiGenerateContentAffinityEgress(frames, {
          affinity,
          codec: producer.services.affinity,
        }),
      ),
    );
    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
