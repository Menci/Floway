import { jsonErrorHttpResponse, type GatewayServices } from '../../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../../lib/encode-http.ts';
import {
  parseGeminiGenerateContentUrl,
  parseGeminiJsonObjectBody,
} from '../../lib/parse-http.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import {
  isJsonObject,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPayloadEx,
} from '@floway-dev/protocols/gemini-generate-content';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

const isGeminiContents = (value: unknown): value is GeminiGenerateContentContent[] =>
  Array.isArray(value);

// `:countTokens` can carry either `contents` directly or a nested
// `generateContentRequest` envelope (Google's SDK shape). Strip any nested
// `model` so the internal payload stays model-free.
const extractCountTokensPayload = (body: Record<string, unknown>): GeminiGenerateContentPayloadEx => {
  if (isJsonObject(body.generateContentRequest)) {
    const { model: _ignoredModel, ...requestRest } = body.generateContentRequest;
    return {
      ...requestRest,
      contents: isGeminiContents(requestRest.contents) ? requestRest.contents : [],
    };
  }
  return {
    contents: isGeminiContents(body.contents) ? body.contents : [],
  };
};

export const parseGeminiGenerateContentCountTokensHttpStage = defineStep({
  name: 'gateway:gemini-generate-content-count-tokens:parse-http',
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
      payload: required<GeminiGenerateContentPayloadEx>(),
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
    if (action !== 'countTokens') {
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

    return await scope.next({
      ...rest,
      modelId: model,
      payload: extractCountTokensPayload(bodyParsed.value),
    });
  },
});
