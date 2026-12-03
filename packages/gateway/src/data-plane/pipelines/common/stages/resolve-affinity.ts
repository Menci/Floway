import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts } from '../facts.ts';
import {
  selectAffinityCandidates,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type AffinitySelectionFailure,
} from '../lib/affinity.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  ProtocolError,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
} from '@floway-dev/upstream';

export interface ResolveAffinityStageOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly filterCandidate?: (candidate: ModelCandidate) => boolean;
  readonly analyze: (
    payload: UpstreamPayload<Op>,
    codec: AffinityCodec,
  ) => Promise<AffinityRequestAnalysis<unknown>>;
  readonly onFailure: (failure: AffinitySelectionFailure) => ProtocolError;
}

// Consumes affinity positions immediately when ordering and filtering attempt
// candidates before failover, turning unresolvable required targets into a
// local protocol error without calling downstream.
export const createResolveAffinityStage = <Op extends UpstreamOperation>(
  options: ResolveAffinityStageOptions<Op>,
) => gatewayOperationFacts<Op>().defineStage({
  name: options.name ?? 'resolve-affinity',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
  },
  execute: async (facts, scope) => {
    const viable = options.filterCandidate === undefined
      ? facts.candidates
      : facts.candidates.filter(options.filterCandidate);
    if (viable.length === 0) {
      return await scope.next({
        ...facts,
        candidates: viable,
      });
    }

    const affinity = await options.analyze(facts.payload, scope.services.affinityCodec);
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: options.onFailure(selection),
        },
      };
    }

    return await scope.next({
      ...facts,
      candidates: selection.candidates,
    });
  },
});
