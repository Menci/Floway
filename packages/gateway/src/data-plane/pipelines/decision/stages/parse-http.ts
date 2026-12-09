import { jsonErrorHttpResponse, type GatewayServices } from '../../common/index.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import {
  openaiErrorBody,
  type DecisionProtocol,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  parseDecisionRequest,
  type CanonicalDecisionRequest,
  type ParsedDecisionRequest,
} from '@floway-dev/protocols/decision';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const createParseDecisionHttpStage = (sourceProtocol: DecisionProtocol) =>
  defineStep({
    name: `gateway:decision:${sourceProtocol}:parse-http`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        'inbound.http.url': required<string>(),
        'inbound.http.method': required<string>(),
        'inbound.http.body': required<HttpRequestBody>(),
      },
      consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
      provides: {
        modelId: required<string>(),
        payload: required<CanonicalDecisionRequest>(),
      },
    },
    shortCircuit: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
    },
    execute: async (req, scope) => {
      const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
      let parsedRequest: ParsedDecisionRequest;
      try {
        if (body.kind !== 'json') {
          throw new Error('Decision request body must be valid JSON');
        }
        parsedRequest = parseDecisionRequest(sourceProtocol, body.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return jsonErrorHttpResponse(400, openaiErrorBody(message, 'api_error'));
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });
