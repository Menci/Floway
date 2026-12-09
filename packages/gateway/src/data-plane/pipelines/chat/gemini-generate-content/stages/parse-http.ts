import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import {
  parseGeminiGenerateContentUrl,
  parseGeminiJsonObjectBody,
} from '../lib/parse-http.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { HttpRequestBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseGeminiGenerateContentHttpStage = defineStep({
  name: 'gateway:gemini-generate-content:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required<{ readonly stream: boolean }>(),
      modelId: required<string>(),
      payload: required<GeminiGenerateContentPayload>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': url,
      'inbound.http.method': _method,
      'inbound.http.body': rawBody,
      ...rest
    } = req;

    const actionParsed = parseGeminiGenerateContentUrl(url);
    if (!actionParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(actionParsed.status, actionParsed.message);
      return jsonErrorHttpResponse(errorPayload.error.code, errorPayload);
    }

    const { model, action } = actionParsed.value;
    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
      return jsonErrorHttpResponse(errorPayload.error.code, errorPayload);
    }

    const bodyParsed = parseGeminiJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return jsonErrorHttpResponse(errorPayload.error.code, errorPayload);
    }

    const { model: _ignoredModel, ...payloadBody } = bodyParsed.value;
    return await scope.next({
      ...rest,
      delivery: { stream: action === 'streamGenerateContent' },
      modelId: model,
      payload: payloadBody as unknown as GeminiGenerateContentPayload,
    });
  },
});
