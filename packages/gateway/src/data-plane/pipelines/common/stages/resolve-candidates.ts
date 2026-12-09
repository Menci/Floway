import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../upstreams/resolution.ts';
import type {
  GatewayCoreResponse,
  GatewayServices,
  ModelRoutedUpstreamOp,
} from '../space.ts';
import { defineSpace, required, type Step } from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  type OperationErrorResponse,
  type UpstreamProtocolError,
} from '@floway-dev/upstream';

export interface ResolveCandidatesStageOptions<Op extends ModelRoutedUpstreamOp = ModelRoutedUpstreamOp> {
  readonly name?: string;
  readonly kind: ModelKind;
  readonly supports?: (candidate: GatewayModelCandidate) => boolean;
  readonly missingModelError: (modelId: string) => OperationErrorResponse<UpstreamProtocolError<Op>>;
  readonly unsupportedModelError: (modelId: string) => OperationErrorResponse<UpstreamProtocolError<Op>>;
}

interface ResolveCandidatesStepRequest {
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
}

export const createResolveCandidatesStage = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
  options: ResolveCandidatesStageOptions<Op>,
): Step<ResolveCandidatesStepRequest, GatewayCoreResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    ResolveCandidatesStepRequest,
    GatewayCoreResponse<Op>,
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
      'outbound.http.head': required,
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
        return sawModel
          ? options.unsupportedModelError(modelId)
          : options.missingModelError(modelId);
      }

      return await scope.next({
        ...rest,
        candidates: viable,
      });
    },
  });
};
