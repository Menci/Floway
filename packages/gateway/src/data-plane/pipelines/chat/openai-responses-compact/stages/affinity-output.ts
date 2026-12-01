import { affinityIdentityForCandidate } from '../../common/lib/affinity/selection.ts';
import { wrapOpenAIResponsesCompactionAffinity } from '../../openai-responses/lib/affinity/egress.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const wrapOpenAIResponsesCompactAffinity = defineStage({
  name: 'openaiResponsesCompact.affinity-output',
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
      needs: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'result') return answer;

    const affinity = affinityIdentityForCandidate({
      upstream: facts.upstream,
      model: facts.model,
      ...(facts.aliasRules !== undefined ? { rules: facts.aliasRules } : {}),
    });
    const result = await wrapOpenAIResponsesCompactionAffinity(answer.outcome.result, {
      affinity,
      codec: scope.services.affinity,
    });
    return { ...answer, outcome: { kind: 'result', result } };
  },
});
