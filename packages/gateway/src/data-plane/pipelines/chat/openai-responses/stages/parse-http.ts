import { gatewayHttpSpaces } from '../../../common/space.ts';
import { parseOpenAIResponsesJsonBody } from '../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';

export const parseOpenAIResponsesHttpStage = gatewayHttpSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:parse-http',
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
      delivery: required,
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
      'inbound.http.body': body,
      ...rest
    } = req;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'inbound.http.head': {
          status: 400,
          headers: [['content-type', 'application/json']],
        },
        'inbound.http.body': {
          kind: 'json',
          value: parsed.error,
        },
      };
    }

    const { modelId, payload } = parsed;
    const wantsStream = payload.stream === true;
    scope.services.dump?.setWantsStream(wantsStream);

    return await scope.next({
      ...rest,
      modelId,
      payload,
      delivery: {
        stream: wantsStream,
      },
    });
  },
});
