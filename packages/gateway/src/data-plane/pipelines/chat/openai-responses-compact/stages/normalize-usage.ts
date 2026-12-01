import { normalizeOpenAIResponsesResourceUsage } from '../../openai-responses/lib/usage.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const normalizeOpenAIResponsesCompactUsage = defineStage({
  name: 'openaiResponsesCompact.normalize-exclusive-cached-tokens',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        upstream: required<UpstreamSnapshot>(),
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

    const result = normalizeOpenAIResponsesResourceUsage(
      answer.outcome.result,
      facts.model.enabledFlags.includes('usage-exclusive-cached-tokens'),
      `${facts.upstream.id}/${facts.model.id}`,
    );
    return result === answer.outcome.result
      ? answer
      : { ...answer, outcome: { kind: 'result', result } };
  },
});
