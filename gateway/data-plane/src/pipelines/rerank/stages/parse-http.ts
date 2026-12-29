import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../common/index.ts';
import { rerankProtocolErrorBody } from '../lib/errors.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type {
  InboundHttpRequestBody,
} from '@floway-dev/protocols/common';
import type { RerankSourceProtocol } from '@floway-dev/protocols/rerank';
import {
  parseRerankRequest,
  type CanonicalRerankRequest,
  type ParsedRerankRequest,
} from '@floway-dev/translate/rerank';

export const createParseRerankHttpStage = (sourceProtocol: RerankSourceProtocol) =>
  defineStep({
    name: `gateway:rerank:${sourceProtocol}:parse-http`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        'inbound.http.url': required<string>(),
        'inbound.http.method': required<string>(),
        'inbound.http.body': required<InboundHttpRequestBody>(),
      },
      consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
      provides: {
        modelId: required<string>(),
        payload: required<CanonicalRerankRequest>(),
      },
    },
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    execute: async (req, scope) => {
      const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
      let parsedRequest: ParsedRerankRequest;
      try {
        if (body.kind !== 'json') {
          throw new Error('Rerank request body must be valid JSON');
        }
        parsedRequest = parseRerankRequest(sourceProtocol, body.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return jsonErrorHttpResponse(400, rerankProtocolErrorBody(sourceProtocol, message));
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });
