import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  rerankRequestIncompatibility,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const rerankFilterCandidatesStage = gatewayOperationFacts<'rerank'>().defineStage({
  name: 'rerank:filter-candidates',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
        requestedModel: required<string>(),
        payload: required<CanonicalRerankRequest>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'rerank'>>(),
    },
  },
  execute: async (facts, scope) => {
    const routable = facts.candidates.filter(
      candidate => candidate.model.endpoints.rerank !== undefined && candidate.model.rerankTarget !== undefined,
    );
    if (routable.length === 0) {
      return await scope.next({
        ...facts,
        candidates: [],
      });
    }

    const viable = routable.filter(
      candidate => rerankRequestIncompatibility(candidate.model.rerankTarget!.protocol, facts.payload) === null,
    );
    if (viable.length === 0) {
      const reasons = [...new Set(routable.flatMap(candidate => {
        const reason = rerankRequestIncompatibility(candidate.model.rerankTarget!.protocol, facts.payload);
        return reason === null ? [] : [reason];
      }))];
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: {
            source: 'local',
            status: 400,
            body: {
              error: {
                type: 'api_error',
                message: `Model ${facts.requestedModel} does not support this rerank request: ${reasons.join('; ')}.`,
              },
            },
          },
        },
      };
    }

    return await scope.next({
      ...facts,
      candidates: viable,
    });
  },
});
