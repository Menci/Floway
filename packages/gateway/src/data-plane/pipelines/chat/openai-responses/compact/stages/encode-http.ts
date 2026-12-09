import { renderOperationErrorResponse } from '../../../../common/lib/errors.ts';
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
      'outbound.http.head': required,
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required,
      'inbound.http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, 'outbound.http.head': headResult, ...rest } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(headResult, response.error, {
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        ...rest,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:openai-responses-compact:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const value = response.value;
    if ('status' in value && value.status === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }

    const completed = completeOpenAIResponsesCompaction(
      value,
      Math.floor(scope.services.startedAt / 1000),
    );
    return {
      ...rest,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'inbound.http.body': { kind: 'json', value: completed },
    };
  },
});
