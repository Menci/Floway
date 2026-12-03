import { enumerateModelCandidates, type ModelCandidate } from '../../../models/resolution.ts';
import { gatewayBaseFacts } from '../facts.ts';
import { required } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';

export interface DiscoverCandidatesStageOptions {
  readonly kind: ModelKind;
  readonly name?: string;
  readonly filter?: (candidate: ModelCandidate) => boolean;
}

// Pure catalog query resolving permitted candidates for the authenticated
// request without fetcher or provider instantiation side effects.
export const createDiscoverCandidatesStage = (options: DiscoverCandidatesStageOptions) =>
  gatewayBaseFacts.defineStage({
    name: options.name ?? `discover-candidates:${options.kind}`,
    through: {
      request: {
        needs: {
          requestedModel: required<string>(),
        },
        provides: {
          candidates: required<readonly ModelCandidate[]>(),
          sawModel: required<boolean>(),
        },
      },
    },
    execute: async (facts, scope) => {
      const { apiKey, user } = scope.services.auth;
      const { candidates, sawModel } = await enumerateModelCandidates({
        subject: user,
        upstreamIds: apiKey.upstreamIds,
        randomizeUpstreams: apiKey.randomizeUpstreams,
        model: facts.requestedModel,
        kind: options.kind,
        repo: scope.services.gatewayRepo,
      });
      return await scope.next({
        ...facts,
        candidates: options.filter === undefined ? candidates : candidates.filter(options.filter),
        sawModel,
      });
    },
  });
