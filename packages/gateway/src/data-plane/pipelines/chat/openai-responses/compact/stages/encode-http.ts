import { renderUpstreamErrorResponse } from '../../../../common/lib/errors.ts';
import { jsonResponseHeaders } from '../../../../common/lib/http-encode.ts';
import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { completeOpenAIResponsesCompaction } from '../../lib/compact.ts';
import { wrapNonJsonOpenAIResponsesError } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const encodeCompactHttpStage = gatewayHttpSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:encode-http',
  response: {
    needs: {
      response: required,
    },
    consumes: ['response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, ...rest } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        ...rest,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value } = response.value;
    if ('status' in value && value.status === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }

    const completed = completeOpenAIResponsesCompaction(
      value,
      Math.floor(scope.services.startedAt / 1000),
    );
    return {
      ...rest,
      'http.head': {
        status: upstreamHead.status,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value: completed },
    };
  },
});
