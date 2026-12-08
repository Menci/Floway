import { enumerateModelCandidates } from '../../../upstreams/resolution.ts';
import {
  gatewayCoreSpaces,
  localApiError,
} from '../../common/index.ts';
import { err, required } from '@floway-dev/pipeline';
import { rerankRequestIncompatibility } from '@floway-dev/protocols/rerank';

export const resolveRerankCandidatesStage = gatewayCoreSpaces.rerank.stage.step({
  name: 'gateway:rerank:resolve-candidates',
  request: {
    needs: {
      modelId: required,
      payload: required,
    },
    provides: {
      candidates: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const model = req.modelId;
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
      const error = sawModel
        ? localApiError(400, `Model ${model} does not support rerank.`)
        : localApiError(404, `Model ${model} is not available on any configured upstream.`);
      return { 'http.head': null, response: err(error) };
    }

    const routable = candidates.flatMap(candidate =>
      candidate.model.endpoints.rerank === undefined || candidate.model.rerankTarget === undefined
        ? []
        : [{ candidate, target: candidate.model.rerankTarget }]);

    if (routable.length === 0) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': null,
        response: err(localApiError(400, `Model ${model} does not support rerank.`)),
      };
    }

    const viable = routable.filter(({ target }) => rerankRequestIncompatibility(target.protocol, req.payload) === null);
    if (viable.length === 0) {
      const reasons = [...new Set(routable.flatMap(({ target }) => {
        const reason = rerankRequestIncompatibility(target.protocol, req.payload);
        return reason === null ? [] : [reason];
      }))];
      scope.services.dump?.error('gateway');
      return {
        'http.head': null,
        response: err(
          localApiError(400, `Model ${model} does not support this rerank request: ${reasons.join('; ')}.`),
        ),
      };
    }

    return await scope.next({
      ...req,
      candidates: viable.map(({ candidate }) => candidate),
    });
  },
});
