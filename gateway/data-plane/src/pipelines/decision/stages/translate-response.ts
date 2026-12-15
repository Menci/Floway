import { decisionGatewayError } from '../lib/errors.ts';
import {
  defineBranch,
  getHeader,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import { renderDecisionResponse } from '@floway-dev/translate/decision';
import {
  operationOk,
  requireDecisionTarget,
  UpstreamContractError,
  type OperationOk,
  type ProtocolOperationError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Cross-dialect decision response translation sitting above target metering
// and below `run-failover` (isomorphic to Chat `route-target`). Translates
// canonical 2xx responses into the caller's source dialect (`canonical.raw` on
// same-dialect passthrough, `renderDecisionResponse` across dialects). A render
// failure occurs after the valid 2xx response has already been billed, so it
// throws `UpstreamContractError` to halt failover and preserve upstream headers
// on the protocol-native 502 response. A prompt the upstream's input policy
// blocked evaluated no question, which Gemini answers with an HTTP 400, so a
// client on another dialect reads that as a 400 in its own envelope.
export const createTranslateDecisionStage = (sourceProtocol: DecisionProtocol) =>
  defineBranch({
    name: `gateway:decision:${sourceProtocol}:translate-response`,
    request: {
      model: required<UpstreamModel>(),
    },
    to: {
      target: {
        response: {
          needs: {
            response: required<ProtocolOperationResult<'decision'>>(),
          },
          provides: {
            response: required<Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'decision'>>>(),
          },
        },
      },
    },
    execute: async (req, scope) => {
      const decisionTarget = requireDecisionTarget(req.model);

      const res = await scope.to.target(req);
      if (!res.response.ok) {
        return { ...res, response: res.response };
      }

      const { head, body: canonical } = res.response.value;
      if (sourceProtocol === decisionTarget.protocol) {
        return { ...res, response: operationOk(head, canonical.raw) };
      }

      if (canonical.blocked !== undefined) {
        const { reason, message } = canonical.blocked;
        return {
          ...res,
          response: decisionGatewayError(
            sourceProtocol,
            400,
            `The upstream blocked the prompt under its input policy (${reason}${message === undefined ? '' : `: ${message}`}).`,
          ),
        };
      }

      try {
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return { ...res, response: operationOk(head, rendered) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new UpstreamContractError(message, {
          status: head.status,
          contentType: getHeader(head.headers, 'content-type') ?? null,
          bodySnippet: '',
          headers: head.headers,
          cause: error,
        });
      }
    },
  });
