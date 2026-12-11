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
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  decisionRequestIncompatibility,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import type {
  OperationOk,
  ProtocolOperationError,
} from '@floway-dev/upstream';

export const createFilterDecisionCandidatesStage = (sourceProtocol: DecisionProtocol) =>
  defineStep({
    name: `gateway:decision:${sourceProtocol}:filter-candidates`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        payload: required<CanonicalDecisionRequest>(),
      },
      provides: {
        candidates: required<readonly GatewayModelCandidate[]>(),
      },
    },
    shortCircuit: {
      response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'decision'>>>(),
    },
    execute: async (req, scope) => {
      const viable: GatewayModelCandidate[] = [];
      const reasons: string[] = [];
      for (const candidate of req.candidates) {
        const target = candidate.model.decisionTarget;
        if (target === undefined) {
          throw new Error(`Decision model ${candidate.model.id} has no outbound target`);
        }
        const reason = decisionRequestIncompatibility(target.protocol, req.payload);
        if (reason === null) {
          viable.push(candidate);
        } else if (!reasons.includes(reason)) {
          reasons.push(reason);
        }
      }

      if (viable.length === 0) {
        scope.services.dump?.error('gateway');
        return {
          response: localApiError(
            400,
            `Model ${req.candidates[0]!.model.id} does not support this decision request: ${reasons.join('; ')}.`,
          ),
        };
      }

      return await scope.next({
        ...req,
        candidates: viable,
      });
    },
  });
