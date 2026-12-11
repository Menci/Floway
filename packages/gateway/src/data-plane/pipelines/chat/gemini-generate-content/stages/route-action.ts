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
    'inbound.http.method': required<string>(),
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  to: {
    generate: {
      request: {
        consumes: ['inbound.http.url', 'inbound.http.method'],
        provides: {
          modelId: required<string>(),
          stream: required<boolean>(),
        },
      },
    },
    countTokens: {
      request: {
        consumes: ['inbound.http.url', 'inbound.http.method'],
        provides: {
          modelId: required<string>(),
        },
      },
    },
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': url,
      'inbound.http.method': _method,
      ...rest
    } = req;
    const parsed = parseGeminiGenerateContentUrl(url);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
      return jsonErrorHttpResponse(payload.error.code, payload);
    }
    const { model, action } = parsed.value;
    if (action === 'countTokens') {
      return await scope.to.countTokens({ ...rest, modelId: model });
    }
    if (action === 'generateContent' || action === 'streamGenerateContent') {
      return await scope.to.generate({
        ...rest,
        modelId: model,
        stream: action === 'streamGenerateContent',
      });
    }
    scope.services.dump?.error('gateway');
    const payload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
    return jsonErrorHttpResponse(payload.error.code, payload);
  },
});
