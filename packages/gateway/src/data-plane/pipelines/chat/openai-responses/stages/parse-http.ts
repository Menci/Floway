import { renderUpstreamErrorResponse } from '../../../common/lib/errors.ts';
import { gatewayHttpSpaces } from '../../../common/space.ts';
import { parseOpenAIResponsesJsonBody } from '../lib/parse-http.ts';
import { wrapNonJsonOpenAIResponsesError } from '../space.ts';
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
      const rendered = renderUpstreamErrorResponse(parsed.error, {
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        'http.head': rendered.head,
        'http.body': rendered.body,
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
