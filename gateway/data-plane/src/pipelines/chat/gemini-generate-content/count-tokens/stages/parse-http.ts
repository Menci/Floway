import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../../common/lib/gemini-errors.ts';
import { parseGeminiJsonObjectBody } from '../../lib/parse-http.ts';
import { isJsonObject, type TextValue } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { type InboundHttpRequestBody } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

const isGeminiContents = (value: unknown): value is GeminiGenerateContentContent<TextValue>[] =>
  Array.isArray(value);

// `:countTokens` accepts either a nested `generateContentRequest` envelope
// (Gemini Developer API SDK shape) or top-level `contents` + `tools` /
// `systemInstruction` / `generationConfig` (Vertex AI `CountTokensRequest`).
// Strip any `model` field so the internal payload stays model-free.
const extractCountTokensPayload = (body: Record<string, unknown>): GeminiGenerateContentPayload<TextValue> => {
  if (isJsonObject(body.generateContentRequest)) {
    const { model: _ignoredModel, ...requestRest } = body.generateContentRequest;
    return {
      ...requestRest,
      contents: isGeminiContents(requestRest.contents) ? requestRest.contents : [],
    };
  }
  const { model: _ignoredModel, ...bodyRest } = body;
  return {
    ...bodyRest,
    contents: isGeminiContents(bodyRest.contents) ? bodyRest.contents : [],
  };
};

export const parseGeminiGenerateContentCountTokensHttpStage = defineStep({
  name: 'gateway:gemini-generate-content-count-tokens:parse-http',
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

    return await scope.next({
      ...rest,
      payload: extractCountTokensPayload(bodyParsed.value),
    });
  },
});
