import { gatewayHttpSpaces } from '../../../common/index.ts';
import { parseAnthropicMessagesHttpBody } from '../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';

export const parseAnthropicMessagesHttpStage = gatewayHttpSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:parse-http',
  request: {
    needs: {
      'inbound.http.url': required,
      'inbound.http.method': required,
      'inbound.http.headers': required,
      'inbound.http.body': required,
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      'inbound.http.headers': required,
      delivery: required,
      modelId: required,
      payload: required,
      anthropicBeta: required,
    },
  },
  shortCircuit: {
    'inbound.http.head': required,
    'inbound.http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'inbound.http.url': _url,
      'inbound.http.method': _method,
      'inbound.http.body': rawBody,
      'inbound.http.headers': rawHeaders,
      ...rest
    } = req;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'inbound.http.head': {
          status: parsed.status,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': { kind: 'json', value: parsed.body },
      };
    }

    return await scope.next({
      ...rest,
      'inbound.http.headers': parsed.headers,
      delivery: { stream: parsed.stream },
      modelId: parsed.modelId,
      payload: parsed.payload,
      anthropicBeta: parsed.anthropicBeta,
    });
  },
});
