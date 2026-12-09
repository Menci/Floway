import { gatewayHttpSpaces } from '../../../common/index.ts';
import { parseAnthropicMessagesHttpBody } from '../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';

export const parseAnthropicMessagesHttpStage = gatewayHttpSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      'http.headers': required,
      delivery: required,
      modelId: required,
      payload: required,
      anthropicBeta: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      'http.headers': rawHeaders,
      ...rest
    } = req;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.status,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: parsed.body },
      };
    }

    return await scope.next({
      ...rest,
      'http.headers': parsed.headers,
      delivery: { stream: parsed.stream },
      modelId: parsed.modelId,
      payload: parsed.payload,
      anthropicBeta: parsed.anthropicBeta,
    });
  },
});
