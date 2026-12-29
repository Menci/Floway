import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { parseGeminiJsonObjectBody } from '../lib/parse-http.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { InboundHttpRequestBody } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';

export const parseGeminiGenerateContentHttpStage = defineStep({
  name: 'gateway:gemini-generate-content:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.body': required<InboundHttpRequestBody>(),
    },
    consumes: ['inbound.http.body'],
    provides: {
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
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
      const errorPayload = geminiRpcErrorPayload(400, bodyParsed.message);
      return jsonErrorHttpResponse(errorPayload.error.code, errorPayload);
    }

    const { model: _ignoredModel, ...payloadBody } = bodyParsed.value;
    return await scope.next({
      ...rest,
      payload: payloadBody as unknown as GeminiGenerateContentPayload<TextValue>,
    });
  },
});
