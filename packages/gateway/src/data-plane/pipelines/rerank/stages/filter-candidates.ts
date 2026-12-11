import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../common/index.ts';
import { rerankGatewayError } from '../lib/errors.ts';
import {
  defineStep,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  rerankRequestIncompatibility,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import type {
  OperationOk,
  ProtocolOperationError,
} from '@floway-dev/upstream';

export const createFilterRerankCandidatesStage = (sourceProtocol: RerankSourceProtocol) =>
  defineStep({
    name: `gateway:rerank:${sourceProtocol}:filter-candidates`,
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
      response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'rerank'>>>(),
    },
    execute: async (req, scope) => {
      const viable = req.candidates.filter(candidate =>
        candidate.model.rerankTarget !== undefined
        && rerankRequestIncompatibility(candidate.model.rerankTarget.protocol, req.payload) === null);
      if (viable.length === 0) {
        const reasons = [...new Set(req.candidates.flatMap(candidate => {
          const target = candidate.model.rerankTarget;
          if (target === undefined) return [];
          const reason = rerankRequestIncompatibility(target.protocol, req.payload);
          return reason === null ? [] : [reason];
        }))];
        scope.services.dump?.error('gateway');
        return rerankGatewayError(
          sourceProtocol,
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
