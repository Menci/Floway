import type { TokenUsage } from '../../../../repo/types.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import { filterResponseHeaders } from '../../common/index.ts';
import { decisionCoreSpace, type DecisionMeasuredUsage } from '../space.ts';
import { err, optional, required } from '@floway-dev/pipeline';
import {
  isJsonObject,
  splitInclusiveInputTokens,
  type DecisionProtocol,
} from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  parseDecisionUsage,
  renderDecisionResponse,
  type DecisionUsage,
} from '@floway-dev/protocols/decision';
import { jsonUpstreamError, upstreamOk } from '@floway-dev/upstream';

// Decision models bill disjoint input and prompt-caching tokens; output tokens
// carry no charge and are omitted from the settled TokenUsage.
const decisionTokenUsage = (usage: DecisionUsage): TokenUsage | null => {
  if (usage.inputTokens === undefined) return null;
  const { input, cacheRead, cacheWrite } = splitInclusiveInputTokens(
    usage.inputTokens,
    usage.cachedTokens,
    usage.cacheWriteTokens,
  );
  return tokenUsage({
    input,
    input_cache_read: cacheRead,
    input_cache_write: cacheWrite,
  });
};

// Inspects buffered upstream responses (parsed with raw-number preservation)
// so cross-dialect renders emit probability tokens unchanged. Usage validation
// (including inclusive prompt-caching bounds) runs before same-protocol pass-
// through so invalid upstream usage becomes an ordinary 502 error. Cross-
// dialect parse/render failures also become 502 upstream errors while
// preserving any already-parsed valid usage for billing.
export const createDecodeDecisionResponseStage = (sourceProtocol: DecisionProtocol) =>
  decisionCoreSpace.stage.step({
    name: `gateway:decision:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        model: required,
      },
    },
    response: {
      needs: {
        response: required,
      },
      provides: {
        response: required,
        decisionUsage: optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const target = req.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const { head, value: body, usageModelKey } = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;
      const safeHeaders = filterResponseHeaders(head.headers, { stripContentType: true });
      const withUsage = (tokens: TokenUsage | null): DecisionMeasuredUsage => ({
        tokens,
        ...(usageModelKey !== undefined ? { usageModelKey } : {}),
      });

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
          return { ...res, decisionUsage: withUsage(null) };
        }

        const error = new Error(
          body.kind !== 'json'
            ? 'Decision response body must be valid JSON'
            : 'Decision response body must be an object',
        );
        return {
          ...res,
          response: err(jsonUpstreamError(
            'http',
            502,
            { error: toInternalDebugError(error) },
            safeHeaders,
          )),
          decisionUsage: withUsage(null),
        };
      }

      let measuredTokens: TokenUsage | null;
      try {
        measuredTokens = decisionTokenUsage(parseDecisionUsage(body.value));
      } catch (error) {
        return {
          ...res,
          response: err(jsonUpstreamError(
            'http',
            502,
            { error: toInternalDebugError(error) },
            safeHeaders,
          )),
        };
      }

      const decisionUsage = withUsage(measuredTokens);
      if (sameProtocol) {
        return { ...res, decisionUsage };
      }

      try {
        const canonical = parseDecisionResponse(target.protocol, body.value);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: upstreamOk(head, { kind: 'json', value: rendered }, usageModelKey),
          decisionUsage,
        };
      } catch (error) {
        return {
          ...res,
          response: err(jsonUpstreamError(
            'http',
            502,
            { error: toInternalDebugError(error) },
            safeHeaders,
          )),
          decisionUsage,
        };
      }
    },
  });
