import type { ModelCandidate } from '../../../../models/resolution.ts';
import { analyzeAnthropicMessagesAffinity } from '../../anthropic-messages/lib/affinity.ts';
import { anthropicMessagesCountTokensTarget } from '../../anthropic-messages/lib/request-shaping.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { selectAffinityCandidates } from '../../common/lib/affinity.ts';
import {
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const filterAnthropicMessagesCountTokensCandidatesStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:filter-candidates',
  through: {
    request: {
      needs: {
        requestedModel: required<string>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
  },
  execute: async (facts, scope) => {
    const viable = facts.candidates.filter(candidate =>
      anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints));
    if (viable.length === 0) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: anthropicServeFailureError(
            noViableCandidateFailure(facts.sawModel, facts.requestedModel),
            'countTokens',
          ),
        },
      };
    }

    const affinity = await analyzeAnthropicMessagesAffinity(facts.payload.body, scope.services.affinityCodec);
    const ordered = selectAffinityCandidates(viable, affinity);
    if ('kind' in ordered) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: anthropicServeFailureError(ordered, 'countTokens'),
        },
      };
    }

    return await scope.next({
      ...facts,
      candidates: ordered.candidates,
    });
  },
});
