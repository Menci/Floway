import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import {
  badGatewayProtocolResponse,
  gatewayCoreResponseSlots,
  protocolErrorResponse,
} from '../../common/index.ts';
import {
  defineBranch,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  DecisionProtocol,
  DecisionTarget,
  OpenAIErrorBody,
} from '@floway-dev/protocols/common';
import {
  renderDecisionResponse,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import {
  operationOk,
  type OperationOk,
  type ProtocolOperationError,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Cross-dialect decision response translation sitting above target metering
// and below `run-failover` (isomorphic to Chat `route-target`). Extracts the
// model's required `decisionTarget` once into the target pipeline and
// translates canonical 2xx responses into the caller's source dialect
// (`canonical.raw` on same-dialect passthrough, `renderDecisionResponse`
// across dialects).
export const createTranslateDecisionStage = (sourceProtocol: DecisionProtocol) =>
  defineBranch({
    name: `gateway:decision:${sourceProtocol}:translate-response`,
    request: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalDecisionRequest>(),
    },
    to: {
      target: {
        request: {
          provides: {
            decisionTarget: required<DecisionTarget>(),
          },
        },
        response: {
          needs: gatewayCoreResponseSlots<'decision'>(),
          provides: {
            response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'decision'>>>(),
          },
        },
      },
    },
    execute: async (req, scope) => {
      const decisionTarget = req.model.decisionTarget;
      if (decisionTarget === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const res = await scope.to.target({
        ...req,
        decisionTarget,
      });
      if (!res.response.ok) {
        return {
          ...res,
          response: res.response,
        };
      }

      const { head, value: canonical } = res.response.value;
      if (sourceProtocol === decisionTarget.protocol) {
        return {
          ...res,
          response: operationOk(head, canonical.raw),
        };
      }

      try {
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: operationOk(head, rendered),
        };
      } catch (error) {
        const badGateway = sourceProtocol === 'openai-decisions'
          ? protocolErrorResponse<OpenAIErrorBody>(
              502,
              openaiInternalErrorPayload(toInternalDebugError(error)),
              head.headers,
            )
          : badGatewayProtocolResponse(head, error);
        return {
          ...res,
          ...badGateway,
        };
      }
    },
  });
