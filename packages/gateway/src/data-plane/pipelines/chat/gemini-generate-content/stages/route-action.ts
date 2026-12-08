import {
  gatewayHttpBaseSpace,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
} from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import { parseGeminiGenerateContentUrl } from '../lib/parse-http.ts';

export const routeGeminiGenerateContentActionStage = gatewayHttpBaseSpace.stage.branch({
  name: 'gateway:gemini-generate-content:route-action',
  request: HTTP_PIPELINE_REQUEST,
  shortCircuit: HTTP_PIPELINE_RESPONSE,
  to: {
    generate: { response: { needs: HTTP_PIPELINE_RESPONSE } },
    countTokens: { response: { needs: HTTP_PIPELINE_RESPONSE } },
  },
  execute: async (req, scope) => {
    const parsed = parseGeminiGenerateContentUrl(req['http.url']);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
      return {
        'http.head': {
          status: payload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: payload },
      };
    }
    if (parsed.value.action === 'countTokens') {
      return await scope.to.countTokens(req);
    }
    if (parsed.value.action === 'generateContent' || parsed.value.action === 'streamGenerateContent') {
      return await scope.to.generate(req);
    }
    scope.services.dump?.error('gateway');
    const payload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${parsed.value.action}`);
    return {
      'http.head': {
        status: payload.error.code,
        headers: [['content-type', 'application/json']],
      },
      'http.body': { kind: 'json', value: payload },
    };
  },
});
