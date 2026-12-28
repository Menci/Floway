import type { GatewayServices } from '../space.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '@floway-dev/gateway-catalog';
import {
  defineStep,
  required,
  service,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { OperationError } from '@floway-dev/upstream';
import type { ModelKind } from '@floway-dev/upstream-shared';

export const createResolveCandidatesStage = <TError>(
  options: {
    readonly name?: string;
    readonly kind: ModelKind;
    readonly supports?: (candidate: GatewayModelCandidate) => boolean;
    readonly missingModelError: (modelId: string) => Err<OperationError<TError>>;
    readonly unsupportedModelError: (modelId: string) => Err<OperationError<TError>>;
  },
) => {
  const stageName = options.name ?? 'gateway:resolve-candidates';

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: { modelId: required<string>() },
      consumes: ['modelId'],
      provides: { candidates: required<readonly GatewayModelCandidate[]>() },
    },
    shortCircuit: {
      response: required<Result<never, OperationError<TError>>>(),
    },
    execute: async (req, scope) => {
      const { modelId, ...rest } = req;
      scope.services.dump?.requestedModel(modelId);

      const { trial } = scope.services;
      const { candidates, sawModel } = trial !== undefined
        ? { candidates: [trial], sawModel: true }
        : await enumerateModelCandidates({
            subject: scope.services.auth.user,
            upstreamIds: scope.services.auth.upstreamIds,
            randomizeUpstreams: scope.services.auth.clientSettings.randomizeUpstreams.value,
            model: modelId,
            kind: options.kind,
            repo: scope.services.gatewayRepo,
          });

      const viable = options.supports === undefined
        ? candidates
        : candidates.filter(options.supports);

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        return {
          response: sawModel
            ? options.unsupportedModelError(modelId)
            : options.missingModelError(modelId),
        };
      }

      return await scope.next({
        ...rest,
        candidates: viable,
      });
    },
  });
};
