import type { TokenUsage } from '../../../../repo/types.ts';
import { badGatewayProtocolResponse } from '../../common/index.ts';
import { decisionTokenUsage } from '../lib/usage.ts';
import {
  defineStep,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isJsonObject,
  type DecisionProtocol,
} from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  parseDecisionUsage,
  renderDecisionResponse,
} from '@floway-dev/protocols/decision';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  ProtocolOperationError,
  ProtocolResponse,
  UpstreamModel,
} from '@floway-dev/upstream';

// Inspects buffered upstream responses (parsed with raw-number preservation)
// so cross-dialect renders emit probability tokens unchanged. Usage validation
// (including inclusive prompt-caching bounds) runs before same-protocol pass-
// through so invalid upstream usage becomes an ordinary 502 error. Cross-
// dialect parse/render failures also become 502 upstream errors while passing
// any already-validated usage to metering via `'decision.usage'`.
export const createDecodeDecisionResponseStage = (sourceProtocol: DecisionProtocol) =>
  defineStep({
    name: `gateway:decision:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        model: required<UpstreamModel>(),
      },
    },
    response: {
      needs: {
        response: required<Result<ProtocolResponse<'decision'>, ProtocolOperationError<'decision'>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      },
      provides: {
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        response: required<Result<ProtocolResponse<'decision'>, ProtocolOperationError<'decision'>>>(),
        'decision.usage': optional<TokenUsage | null>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const headResult = res['outbound.http.head'];
      if (!headResult.ok) {
        throw new Error(`gateway:decision:${sourceProtocol}:decode-response: successful response arrived without outbound.http.head`);
      }

      const target = req.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const head = headResult.value;
      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (body.kind !== 'json' || !isJsonObject(body.value)) {
        if (sameProtocol) {
          if (body.kind !== 'json') {
            scope.log.warn(
              `decision: failed to parse 2xx upstream body for ${req.model.id}; usage row will be request-only`,
              { bodyKind: body.kind },
            );
          } else {
            scope.log.warn(
              `decision: non-object 2xx upstream body for ${req.model.id}; usage row will be request-only`,
            );
          }
          return { ...res, 'decision.usage': null };
        }

        const error = new Error(
          body.kind !== 'json'
            ? 'Decision response body must be valid JSON'
            : 'Decision response body must be an object',
        );
        return {
          ...res,
          ...badGatewayProtocolResponse(head, error),
          'decision.usage': null,
        };
      }

      let measuredTokens: TokenUsage | null;
      try {
        measuredTokens = decisionTokenUsage(parseDecisionUsage(body.value));
      } catch (error) {
        return {
          ...res,
          ...badGatewayProtocolResponse(head, error),
        };
      }

      if (sameProtocol) {
        return { ...res, 'decision.usage': measuredTokens };
      }

      try {
        const canonical = parseDecisionResponse(target.protocol, body.value);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          'decision.usage': measuredTokens,
        };
      } catch (error) {
        return {
          ...res,
          ...badGatewayProtocolResponse(head, error),
          'decision.usage': measuredTokens,
        };
      }
    },
  });
