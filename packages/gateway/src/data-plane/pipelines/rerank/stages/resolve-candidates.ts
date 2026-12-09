import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../upstreams/resolution.ts';
import {
  localApiError,
  type GatewayServices,
} from '../../common/index.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  rerankRequestIncompatibility,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const resolveRerankCandidatesStage = defineStep({
  name: 'gateway:rerank:resolve-candidates',
  services: service<GatewayServices>(),
  request: {
    needs: {
      modelId: required<string>(),
      payload: required<CanonicalRerankRequest>(),
    },
    consumes: ['modelId'],
    provides: {
      candidates: required<readonly GatewayModelCandidate[]>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'rerank'>, UpstreamOperationError<'rerank'>>>(),
  },
  execute: async (req, scope) => {
    const { modelId: model, ...rest } = req;
    scope.services.dump?.requestedModel(model);

    const { candidates, sawModel } = await enumerateModelCandidates({
      subject: scope.services.auth.user,
      upstreamIds: scope.services.auth.upstreamIds,
      randomizeUpstreams: scope.services.auth.randomizeUpstreams,
      model,
      kind: 'rerank',
      repo: scope.services.gatewayRepo,
    });

    if (candidates.length === 0) {
      scope.services.dump?.error('gateway');
      return sawModel
        ? localApiError(400, `Model ${model} does not support rerank.`)
        : localApiError(404, `Model ${model} is not available on any configured upstream.`);
    }

    const routable = candidates.flatMap(candidate =>
      candidate.model.endpoints.rerank === undefined || candidate.model.rerankTarget === undefined
        ? []
        : [{ candidate, target: candidate.model.rerankTarget }]);

    if (routable.length === 0) {
      scope.services.dump?.error('gateway');
      return localApiError(400, `Model ${model} does not support rerank.`);
    }

    const viable = routable.filter(({ target }) => rerankRequestIncompatibility(target.protocol, req.payload) === null);
    if (viable.length === 0) {
      const reasons = [...new Set(routable.flatMap(({ target }) => {
        const reason = rerankRequestIncompatibility(target.protocol, req.payload);
        return reason === null ? [] : [reason];
      }))];
      scope.services.dump?.error('gateway');
      return localApiError(400, `Model ${model} does not support this rerank request: ${reasons.join('; ')}.`);
    }

    return await scope.next({
      ...rest,
      candidates: viable.map(({ candidate }) => candidate),
    });
  },
});
