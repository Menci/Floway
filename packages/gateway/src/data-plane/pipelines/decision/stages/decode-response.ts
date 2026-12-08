import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { filterResponseHeaders } from '../../common/index.ts';
import { decisionCoreSpace, type DecisionUsage } from '../space.ts';
import { err, ok, optional, required } from '@floway-dev/pipeline';
import { isJsonObject, type DecisionProtocol } from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  parseDecisionUsage,
  renderDecisionResponse,
} from '@floway-dev/protocols/decision';
import { jsonProtocolError } from '@floway-dev/upstream';

// Inspects buffered upstream responses (parsed with raw-number preservation)
// so cross-dialect renders emit probability tokens unchanged. Cross-dialect
// parse/render failures become ordinary 502 upstream errors so performance
// settles as failed while any already-parsed upstream usage is still billed.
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
        'http.head': required,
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

      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        if (body.kind !== 'json') {
          scope.log.warn(
            `decision: failed to parse 2xx upstream body for ${req.model.id}; usage row will be request-only`,
            { bodyKind: body.kind },
          );
          return { ...res, decisionUsage: {} };
        }
        if (!isJsonObject(body.value)) {
          scope.log.warn(
            `decision: non-object 2xx upstream body for ${req.model.id}; usage row will be request-only`,
          );
          return { ...res, decisionUsage: {} };
        }
        const usage = parseDecisionUsage(body.value);
        return {
          ...res,
          decisionUsage: usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens },
        };
      }

      let measuredUsage: DecisionUsage = {};
      try {
        if (body.kind !== 'json') {
          throw new Error('Decision response body must be valid JSON');
        }
        if (!isJsonObject(body.value)) {
          throw new Error('Decision response body must be an object');
        }
        const usage = parseDecisionUsage(body.value);
        measuredUsage = usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens };
        const canonical = parseDecisionResponse(target.protocol, body.value);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          decisionUsage: measuredUsage,
        };
      } catch (error) {
        const safeHeaders = res['http.head'] === null
          ? undefined
          : filterResponseHeaders(res['http.head'].headers, { stripContentType: true });
        return {
          ...res,
          response: err(jsonProtocolError(
            502,
            { error: toInternalDebugError(error) },
            'upstream',
            safeHeaders,
          )),
          decisionUsage: measuredUsage,
        };
      }
    },
  });
