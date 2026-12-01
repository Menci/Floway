import { projectOpenAIResponsesCollaboration } from '../../openai-responses/lib/items/collaboration.ts';
import { compactGenerationPayload, openaiResponsesCompactSpace } from '../lib/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const applyOpenAIResponsesCompactCollaboration = defineStage({
  name: 'openaiResponsesCompact.apply-collaboration-namespace',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    if (!facts.model.enabledFlags.includes('openai-responses-collaboration-shim')) {
      return await scope.next(facts);
    }
    const projection = projectOpenAIResponsesCollaboration(compactGenerationPayload(facts.payload));
    if (projection === undefined) return await scope.next(facts);

    const payload: CanonicalOpenAIResponsesCompactPayload = {
      ...projection.payload,
      ...(facts.payload.prompt_cache_options === null ? { prompt_cache_options: null } : {}),
    };
    const answer = await scope.next({ ...facts, payload });
    if (answer.outcome.kind !== 'result') return answer;

    return {
      ...answer,
      outcome: {
        kind: 'result',
        result: projection.restoreCompactionResult(answer.outcome.result),
      },
    };
  },
});
