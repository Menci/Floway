import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import { parseGeminiJsonObjectBody } from '../lib/parse-http.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';

export const parseGeminiGenerateContentHttpStage = defineStep({
  name: 'gateway:gemini-generate-content:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.body'],
    provides: {
      payload: required<GeminiGenerateContentPayloadEx>(),
    },
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.body': rawBody, ...rest } = req;

    const bodyParsed = parseGeminiJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return jsonErrorHttpResponse(errorPayload.error.code, errorPayload);
    }

    const { model: _ignoredModel, ...payloadBody } = bodyParsed.value;
    return await scope.next({
      ...rest,
      payload: payloadBody as unknown as GeminiGenerateContentPayloadEx,
    });
  },
});
