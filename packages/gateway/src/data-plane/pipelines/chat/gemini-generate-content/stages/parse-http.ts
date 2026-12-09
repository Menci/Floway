import { gatewayHttpSpaces } from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import {
  parseGeminiGenerateContentUrl,
  parseGeminiJsonObjectBody,
} from '../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';

export const parseGeminiGenerateContentHttpStage = gatewayHttpSpaces.geminiGenerateContent.stage.step({
  name: 'gateway:gemini-generate-content:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      delivery: required,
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
    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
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

    const { model: _ignoredModel, ...payloadBody } = bodyParsed.value;
    return await scope.next({
      ...rest,
      delivery: { stream: action === 'streamGenerateContent' },
      modelId: model,
      payload: payloadBody as unknown as GeminiGenerateContentPayload,
    });
  },
});
