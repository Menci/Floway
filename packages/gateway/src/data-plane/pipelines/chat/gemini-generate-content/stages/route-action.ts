import {
  gatewayHttpBaseSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
} from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import { parseGeminiGenerateContentUrl } from '../lib/parse-http.ts';

export const routeGeminiGenerateContentActionStage = gatewayHttpBaseSpace.stage.branch({
  name: 'gateway:gemini-generate-content:route-action',
  request: INBOUND_HTTP_REQUEST,
  shortCircuit: INBOUND_HTTP_RESPONSE,
  to: {
    generate: { response: { needs: INBOUND_HTTP_RESPONSE } },
    countTokens: { response: { needs: INBOUND_HTTP_RESPONSE } },
  },
  execute: async (req, scope) => {
    const parsed = parseGeminiGenerateContentUrl(req['inbound.http.url']);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
      return {
        'inbound.http.head': {
          status: payload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': { kind: 'json', value: payload },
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
      'inbound.http.head': {
        status: payload.error.code,
        headers: [['content-type', 'application/json']],
      },
      'inbound.http.body': { kind: 'json', value: payload },
    };
  },
});
