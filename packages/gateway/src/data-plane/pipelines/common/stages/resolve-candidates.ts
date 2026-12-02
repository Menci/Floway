import { enumerateModelCandidates, type ModelCandidate } from '../../../models/resolution.ts';
import { gatewayBaseFacts, type GatewayAuth } from '../facts.ts';
import { required } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';

export interface ResolveCandidatesStageOptions {
  readonly kind: ModelKind;
  readonly name?: string;
  readonly filter?: (candidate: ModelCandidate) => boolean;
}

export const createResolveCandidatesStage = (options: ResolveCandidatesStageOptions) =>
  gatewayBaseFacts.defineStage({
    name: options.name ?? `resolve-candidates:${options.kind}`,
    through: {
      request: {
        needs: {
          auth: required<GatewayAuth>(),
          requestedModel: required<string>(),
        },
        provides: {
          candidates: required<readonly ModelCandidate[]>(),
          sawModel: required<boolean>(),
        },
      },
    },
    execute: async (facts, scope) => {
      const { candidates, sawModel } = await enumerateModelCandidates({
        subject: facts.auth.user,
        upstreamIds: facts.auth.apiKey.upstreamIds,
        randomizeUpstreams: facts.auth.apiKey.randomizeUpstreams,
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
