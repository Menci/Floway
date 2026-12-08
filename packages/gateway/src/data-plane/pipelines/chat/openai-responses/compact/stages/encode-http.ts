import { renderUpstreamErrorResponse } from '../../../../common/errors.ts';
import { jsonResponseHeaders } from '../../../../common/http-encode.ts';
import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { completeOpenAIResponsesCompaction } from '../../lib/compact.ts';
import { wrapNonJsonOpenAIResponsesError } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const encodeCompactHttpStage = gatewayHttpSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:encode-http',
  request: {
    needs: {
      delivery: required,
    },
  },
  response: {
    needs: {
      'upstream.head': required,
      response: required,
    },
    consumes: ['upstream.head', 'response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const { delivery } = req;
    const res = await scope.next(req);
    const { 'upstream.head': upstreamHead, response, ...rest } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        head: upstreamHead,
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      });
      return {
        ...rest,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const rawStatus = (response.value as { status?: unknown }).status;
    if (rawStatus === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }

    const completed = completeOpenAIResponsesCompaction(response.value, delivery.createdAt);
    return {
      ...rest,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value: completed },
    };
  },
});
