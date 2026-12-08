import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
} from '../../../../common/index.ts';
import { renderAnthropicMessagesError } from '../../lib/encode-http.ts';
import { required } from '@floway-dev/pipeline';

export const encodeAnthropicMessagesCountTokensHttpStage = gatewayHttpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'gateway:anthropic-messages-count-tokens:encode-http',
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
    const res = await scope.next(req);
    const { 'upstream.head': upstreamHead, response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderAnthropicMessagesError(response.error, upstreamHead);
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    return {
      ...restRes,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value: response.value },
    };
  },
});
