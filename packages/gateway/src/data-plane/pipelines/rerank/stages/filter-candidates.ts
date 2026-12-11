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
      const viable: GatewayModelCandidate[] = [];
      const reasons: string[] = [];
      for (const candidate of req.candidates) {
        const target = candidate.model.rerankTarget;
        if (target === undefined) {
          throw new Error(`Rerank model ${candidate.model.id} has no outbound target`);
        }
        const reason = rerankRequestIncompatibility(target.protocol, req.payload);
        if (reason === null) {
          viable.push(candidate);
        } else if (!reasons.includes(reason)) {
          reasons.push(reason);
        }
      }

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        return {
          response: rerankGatewayError(
            sourceProtocol,
            400,
            `Model ${req.candidates[0]!.model.id} does not support this rerank request: ${reasons.join('; ')}.`,
          ),
        };
      }

      return await scope.next({
        ...req,
        candidates: viable,
      });
    },
  });
