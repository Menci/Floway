import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../upstreams/resolution.ts';
import type { GatewayServices } from '../space.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { ModelKind } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
  OperationErrorResponse,
} from '@floway-dev/upstream';

export interface ResolveCandidatesStageOptions<TError = unknown> {
  readonly name?: string;
  readonly kind: ModelKind;
  readonly supports?: (candidate: GatewayModelCandidate) => boolean;
  readonly missingModelError: (modelId: string) => OperationErrorResponse<TError>;
  readonly unsupportedModelError: (modelId: string) => OperationErrorResponse<TError>;
}

export const createResolveCandidatesStage = <TError>(
  options: ResolveCandidatesStageOptions<TError>,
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
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<never, OperationError<TError>>>(),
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
