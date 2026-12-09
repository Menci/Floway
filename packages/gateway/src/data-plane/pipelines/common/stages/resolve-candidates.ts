import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../upstreams/resolution.ts';
import type {
  GatewayCoreModelRoutedBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
  ModelRoutedUpstreamOp,
} from '../space.ts';
import { defineSpace, err, required, type Step } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';
import { UPSTREAM_OP_SLUG, type UpstreamError } from '@floway-dev/upstream';

export interface ResolveCandidatesStageOptions {
  readonly name?: string;
  readonly kind: ModelKind;
  readonly supports?: (candidate: GatewayModelCandidate) => boolean;
  readonly missingModelError: (modelId: string) => UpstreamError;
  readonly unsupportedModelError: (modelId: string) => UpstreamError;
}

export const createResolveCandidatesStage = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
  options: ResolveCandidatesStageOptions,
): Step<GatewayCoreModelRoutedBaseRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    GatewayCoreModelRoutedBaseRequest<Op>,
    GatewayCoreOpResponse<Op>,
    GatewayServices
  >();
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:resolve-candidates`;

  return space.stage.step({
    name: stageName,
    request: {
      needs: { modelId: required },
      consumes: ['modelId'],
      provides: { candidates: required },
    },
    shortCircuit: {
      response: required,
    },
    execute: async (req, scope) => {
      const { modelId, ...rest } = req;
      scope.services.dump?.requestedModel(modelId);

      const { candidates, sawModel } = await enumerateModelCandidates({
        subject: scope.services.auth.user,
        upstreamIds: scope.services.auth.upstreamIds,
        randomizeUpstreams: scope.services.auth.randomizeUpstreams,
        model: modelId,
        kind: options.kind,
        repo: scope.services.gatewayRepo,
      });

      const viable = options.supports === undefined
        ? candidates
        : candidates.filter(options.supports);

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        const error = sawModel
          ? options.unsupportedModelError(modelId)
          : options.missingModelError(modelId);
        return {
          response: err(error),
        };
      }

      return await scope.next({
        ...rest,
        candidates: viable,
      });
    },
  });
};
