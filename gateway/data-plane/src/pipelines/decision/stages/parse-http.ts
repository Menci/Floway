import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
  type InboundHttpRequestBody,
} from '../../common/index.ts';
import { decisionErrorBody } from '../lib/errors.ts';
import { LazyTextBlobError } from '@floway-dev/json-shared';
import { defineStep, getHeader, required, service, type HttpHeaders } from '@floway-dev/pipeline';
import { isMultipartFormDataMediaType } from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import {
  parseDecisionRequest,
  parseSystemOneMultipartRequest,
  type CanonicalDecisionRequest,
  type ParsedDecisionRequest,
} from '@floway-dev/translate/decision';

export const createParseDecisionHttpStage = (sourceProtocol: DecisionProtocol) =>
  defineStep({
    name: `gateway:decision:${sourceProtocol}:parse-http`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        'inbound.http.url': required<string>(),
        'inbound.http.method': required<string>(),
        'inbound.http.headers': required<HttpHeaders>(),
        'inbound.http.body': required<InboundHttpRequestBody>(),
      },
      consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
      provides: {
        modelId: required<string>(),
        payload: required<CanonicalDecisionRequest>(),
      },
    },
    shortCircuit: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    execute: async (req, scope) => {
      const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
      let parsedRequest: ParsedDecisionRequest;
      try {
        const contentType = getHeader(rest['inbound.http.headers'], 'content-type');
        if (sourceProtocol === 'typesafe-systemone' && isMultipartFormDataMediaType(contentType)) {
          if (body.kind !== 'multipart') {
            throw new Error('System One multipart/form-data request body is malformed');
          }
          parsedRequest = await parseSystemOneMultipartRequest(body.parts, scope.services.fileStore);
        } else {
          if (body.kind !== 'json') {
            throw new Error('Decision request body must be valid JSON');
          }
          parsedRequest = parseDecisionRequest(sourceProtocol, body.value);
        }
      } catch (error) {
        if (error instanceof LazyTextBlobError) throw error;
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return jsonErrorHttpResponse(400, decisionErrorBody(sourceProtocol, 400, message));
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });
