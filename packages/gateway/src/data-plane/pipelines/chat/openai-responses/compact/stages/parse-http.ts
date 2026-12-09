import { renderUpstreamErrorResponse } from '../../../../common/lib/errors.ts';
import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { parseOpenAIResponsesJsonBody } from '../../lib/parse-http.ts';
import { wrapNonJsonOpenAIResponsesError } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const parseCompactHttpStage = gatewayHttpSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:parse-http',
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

    scope.services.dump?.setWantsStream(false);

    return await scope.next({
      ...rest,
      modelId: parsed.modelId,
      payload: parsed.payload,
    });
  },
});
