import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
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
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

export const filterRerankCandidatesStage = defineStep({
  name: 'gateway:rerank:filter-candidates',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<CanonicalRerankRequest>(),
    },
    provides: {
      candidates: required<readonly GatewayModelCandidate[]>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'rerank'>, ProtocolOperationError<'rerank'>>>(),
  },
  execute: async (req, scope) => {
    const viable = req.candidates.filter(candidate =>
      rerankRequestIncompatibility(candidate.model.rerankTarget!.protocol, req.payload) === null);
    if (viable.length === 0) {
      const reasons = [...new Set(req.candidates.flatMap(candidate => {
        const reason = rerankRequestIncompatibility(candidate.model.rerankTarget!.protocol, req.payload);
        return reason === null ? [] : [reason];
      }))];
      scope.services.dump?.error('gateway');
      return localApiError(
        400,
        `Model ${req.candidates[0]!.model.id} does not support this rerank request: ${reasons.join('; ')}.`,
      );
    }

    return await scope.next({
      ...req,
      candidates: viable,
    });
  },
});
