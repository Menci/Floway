import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { filterResponseHeaders } from '../../common/index.ts';
import { rerankCoreSpace, type RerankUsage } from '../space.ts';
import { err, optional, required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  parseRerankResponse,
  parseRerankUsage,
  renderRerankResponse,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import { jsonUpstreamError, upstreamOk } from '@floway-dev/upstream';

// Inspects buffered upstream responses, extracts rerank usage into a typed
// response field, and performs cross-dialect response translation below
// metering. Cross-dialect parse/validation/render failures become ordinary 502
// upstream errors so performance settles as failed while any already-parsed
// upstream usage is still billed.
export const createDecodeRerankResponseStage = (sourceProtocol: RerankSourceProtocol) =>
  rerankCoreSpace.stage.step({
    name: `gateway:rerank:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        model: required,
        payload: required,
      },
    },
    response: {
      needs: {
        response: required,
      },
      provides: {
        response: required,
        rerankUsage: optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const target = req.model.rerankTarget;
      if (target === undefined) {
        throw new Error(`Rerank model ${req.model.id} has no outbound target`);
      }

      const { head, value: body, usageModelKey } = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;
      const withUsage = (
        usage: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>,
      ): RerankUsage => (
        usageModelKey === undefined ? usage : { ...usage, usageModelKey }
      );

      if (sameProtocol) {
        if (body.kind !== 'json') {
          scope.log.warn(
            `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only`,
            { bodyKind: body.kind },
          );
          return { ...res, rerankUsage: withUsage({}) };
        }
        try {
          const measuredUsage = parseRerankUsage(target.protocol, body.value);
          return { ...res, rerankUsage: withUsage(measuredUsage) };
        } catch (error) {
          scope.log.warn(
            `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...res, rerankUsage: withUsage({}) };
        }
      }

      let measuredUsage: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'> = {};
      try {
        if (body.kind !== 'json') {
          throw new Error('Rerank response body must be valid JSON');
        }
        measuredUsage = parseRerankUsage(target.protocol, body.value);
        const canonical = parseRerankResponse(target.protocol, body.value);
        const rendered = renderRerankResponse(sourceProtocol, target.protocol, canonical, req.payload);
        return {
          ...res,
          response: upstreamOk(head, { kind: 'json', value: rendered }, usageModelKey),
          rerankUsage: withUsage(measuredUsage),
        };
      } catch (error) {
        const safeHeaders = filterResponseHeaders(head.headers, { stripContentType: true });
        return {
          ...res,
          response: err(jsonUpstreamError(
            'http',
            502,
            { error: toInternalDebugError(error) },
            safeHeaders,
          )),
          rerankUsage: withUsage(measuredUsage),
        };
      }
    },
  });
