import {
  jsonErrorHttpResponse,
  type GatewayServices,
} from '../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../lib/encode-http.ts';
import { parseGeminiGenerateContentUrl } from '../lib/parse-http.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const routeGeminiGenerateContentActionStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-action',
  services: service<GatewayServices>(),
  request: {
    'inbound.http.url': required<string>(),
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  to: {
    generate: {},
    countTokens: {},
  },
  execute: async (req, scope) => {
    const parsed = parseGeminiGenerateContentUrl(req['inbound.http.url']);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
      return jsonErrorHttpResponse(payload.error.code, payload);
    }
    if (parsed.value.action === 'countTokens') {
      return await scope.to.countTokens(req);
    }
    if (parsed.value.action === 'generateContent' || parsed.value.action === 'streamGenerateContent') {
      return await scope.to.generate(req);
    }
    scope.services.dump?.error('gateway');
    const payload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${parsed.value.action}`);
    return jsonErrorHttpResponse(payload.error.code, payload);
  },
});
