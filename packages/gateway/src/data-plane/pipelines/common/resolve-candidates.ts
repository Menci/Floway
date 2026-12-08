import {
  gatewayCoreSpace,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
} from './space.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../upstreams/resolution.ts';
import { required, type Step } from '@floway-dev/pipeline';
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
  op: Op,
  options: ResolveCandidatesStageOptions,
): Step<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = gatewayCoreSpace(op);
  const stageName = options.name ?? `gateway:resolve-candidates:${options.kind}`;

  return space.stage.step({
    name: stageName,
    request: {
      needs: { modelId: required },
      provides: { candidates: required },
    },
    shortCircuit: {
      http: required,
      outcome: required,
    },
    execute: async (req, scope) => {
      scope.services.dump?.requestedModel(req.modelId);

      const { candidates, sawModel } = await enumerateModelCandidates({
        subject: scope.services.auth.user,
        upstreamIds: scope.services.auth.upstreamIds,
        randomizeUpstreams: scope.services.auth.randomizeUpstreams,
        model: req.modelId,
        kind: options.kind,
        repo: scope.services.gatewayRepo,
      });

      const viable = options.supports === undefined
        ? candidates
        : candidates.filter(options.supports);

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        const error = sawModel
          ? options.unsupportedModelError(req.modelId)
          : options.missingModelError(req.modelId);
        return {
          http: null,
          outcome: { kind: 'error', error } as UpstreamOutcome<Op>,
        };
      }

      return await scope.next({
        ...req,
        candidates: viable,
      });
    },
  });
};
