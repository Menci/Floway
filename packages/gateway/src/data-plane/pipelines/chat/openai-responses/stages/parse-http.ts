import { gatewayHttpSpaces } from '../../../common/space.ts';
import { parseOpenAIResponsesJsonBody } from '../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';

export const parseOpenAIResponsesHttpStage = gatewayHttpSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
      delivery: required,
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
      'http.body': body,
      ...rest
    } = req;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.error.status ?? 400,
          headers: parsed.error.headers ?? [['content-type', 'application/json']],
        },
        'http.body': parsed.error.body,
      };
    }

    const { payload } = parsed;
    const wantsStream = payload.stream === true;
    const createdAt = Math.floor(scope.services.startedAt / 1000);
    scope.services.dump?.requestedModel(payload.model);
    scope.services.dump?.setWantsStream(wantsStream);

    return await scope.next({
      ...rest,
      modelId: payload.model,
      payload,
      delivery: {
        stream: wantsStream,
        createdAt,
      },
    });
  },
});
