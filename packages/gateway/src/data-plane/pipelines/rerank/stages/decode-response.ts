import { badGatewayProtocolResponse } from '../../common/index.ts';
import type { RerankUsage } from '../lib/usage.ts';
import {
  defineStep,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  parseRerankResponse,
  parseRerankUsage,
  renderRerankResponse,
  type CanonicalRerankRequest,
} from '@floway-dev/protocols/rerank';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  ProtocolOperationError,
  ProtocolResponse,
  UpstreamModel,
} from '@floway-dev/upstream';

// Inspects buffered upstream responses, passes structured usage to metering
// via `'rerank.usage'`, and performs cross-dialect response translation below
// metering. Cross-dialect parse/validation/render failures become ordinary 502
// upstream errors so performance settles as failed while any already-parsed
// upstream usage is still billed.
export const createDecodeRerankResponseStage = (sourceProtocol: RerankSourceProtocol) =>
  defineStep({
    name: `gateway:rerank:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<CanonicalRerankRequest>(),
      },
    },
    response: {
      needs: {
        response: required<Result<ProtocolResponse<'rerank'>, ProtocolOperationError<'rerank'>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      },
      provides: {
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        response: required<Result<ProtocolResponse<'rerank'>, ProtocolOperationError<'rerank'>>>(),
        'rerank.usage': optional<RerankUsage>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const headResult = res['outbound.http.head'];
      if (!headResult.ok) {
        throw new Error(`gateway:rerank:${sourceProtocol}:decode-response: successful response arrived without outbound.http.head`);
      }

      const target = req.model.rerankTarget;
      if (target === undefined) {
        throw new Error(`Rerank model ${req.model.id} has no outbound target`);
      }

      const head = headResult.value;
      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        if (body.kind !== 'json') {
          scope.log.warn(
            `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only`,
            { bodyKind: body.kind },
          );
          return { ...res, 'rerank.usage': {} };
        }
        try {
          const measuredUsage = parseRerankUsage(target.protocol, body.value);
          return { ...res, 'rerank.usage': measuredUsage };
        } catch (error) {
          scope.log.warn(
            `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...res, 'rerank.usage': {} };
        }
      }

      let measuredUsage: RerankUsage = {};
      try {
        if (body.kind !== 'json') {
          throw new Error('Rerank response body must be valid JSON');
        }
        measuredUsage = parseRerankUsage(target.protocol, body.value);
        const canonical = parseRerankResponse(target.protocol, body.value);
        const rendered = renderRerankResponse(sourceProtocol, target.protocol, canonical, req.payload);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          'rerank.usage': measuredUsage,
        };
      } catch (error) {
        return {
          ...res,
          ...badGatewayProtocolResponse(head, error),
          'rerank.usage': measuredUsage,
        };
      }
    },
  });
