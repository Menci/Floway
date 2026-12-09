import { gatewayHttpSpaces } from '../../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../../lib/encode-http.ts';
import {
  parseGeminiGenerateContentUrl,
  parseGeminiJsonObjectBody,
} from '../../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

const isGeminiContents = (value: unknown): value is GeminiGenerateContentContent[] =>
  Array.isArray(value);

// `:countTokens` can carry either `contents` directly or a nested
// `generateContentRequest` envelope (Google's SDK shape). Strip any nested
// `model` so the internal payload stays model-free.
const extractCountTokensPayload = (body: Record<string, unknown>): GeminiGenerateContentPayload => {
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

export const parseGeminiGenerateContentCountTokensHttpStage = gatewayHttpSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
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
      return {
        'inbound.http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': { kind: 'json', value: errorPayload },
      };
    }

    const { model, action } = actionParsed.value;
    if (action !== 'countTokens') {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
      return {
        'inbound.http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': { kind: 'json', value: errorPayload },
      };
    }

    const bodyParsed = parseGeminiJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return {
        'inbound.http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': { kind: 'json', value: errorPayload },
      };
    }

    return await scope.next({
      ...rest,
      modelId: model,
      payload: extractCountTokensPayload(bodyParsed.value),
    });
  },
});
