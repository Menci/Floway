import {
  jsonErrorHttpResponse,
  type GatewayServices,
  type InboundHttpRawBody,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { parseGeminiGenerateContentUrl } from '../lib/parse-http.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';

export const routeGeminiGenerateContentActionStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-action',
  services: service<GatewayServices>(),
  request: {
    'inbound.http.url': required<string>(),
    'inbound.http.method': required<string>(),
    'inbound.http.raw': required<InboundHttpRawBody>(),
  },
  shortCircuit: {
    'inbound.http.response': required<InboundHttpResponseValue>(),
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
    const discardRaw = (): void => {
      if (rest['inbound.http.raw'] !== null) scope.discard(rest['inbound.http.raw']);
    };
    const parsed = parseGeminiGenerateContentUrl(url);
    if (!parsed.ok) {
      discardRaw();
      scope.services.dump?.error('gateway');
      const payload = geminiRpcErrorPayload(parsed.status, parsed.message);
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
    discardRaw();
    scope.services.dump?.error('gateway');
    const payload = geminiRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
    return jsonErrorHttpResponse(payload.error.code, payload);
  },
});
