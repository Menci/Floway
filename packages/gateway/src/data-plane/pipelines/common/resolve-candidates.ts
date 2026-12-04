import {
  defineGatewayOpFacts,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
} from './facts.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../upstreams/resolution.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';
import type { ProtocolError, UpstreamOp, UpstreamOutcome } from '@floway-dev/upstream';

export interface ResolveCandidatesStageOptions {
  readonly name?: string;
  readonly kind: ModelKind;
  readonly supports?: (candidate: GatewayModelCandidate) => boolean;
  readonly missingModelError: (modelId: string) => ProtocolError;
  readonly unsupportedModelError: (modelId: string) => ProtocolError;
}

export const createResolveCandidatesStage = <Op extends UpstreamOp>(
  options: ResolveCandidatesStageOptions,
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices, 'through'> => {
  const space = defineGatewayOpFacts<Op>();
  const stageName = options.name ?? `gateway:resolve-candidates:${options.kind}`;

  return space.defineStage({
    name: stageName,
    through: {
      request: {
        needs: { modelId: required },
        provides: { candidates: required },
      },
    },
    return: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      scope.services.dump?.requestedModel(facts.modelId);

      const { candidates, sawModel } = await enumerateModelCandidates({
        subject: scope.services.auth.user,
        upstreamIds: scope.services.auth.upstreamIds,
        randomizeUpstreams: scope.services.auth.randomizeUpstreams,
        model: facts.modelId,
        kind: options.kind,
        repo: scope.services.gatewayRepo,
      });

      const viable = options.supports === undefined
        ? candidates
        : candidates.filter(options.supports);

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        const error = sawModel
          ? options.unsupportedModelError(facts.modelId)
          : options.missingModelError(facts.modelId);
        return {
          http: null,
          outcome: { kind: 'error', error } as UpstreamOutcome<Op>,
        };
      }

      return await scope.next({
        ...facts,
        candidates: viable,
      });
    },
  });
};
