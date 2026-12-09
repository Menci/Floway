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
    const { response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderAnthropicMessagesError(response.error);
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value } = response.value;
    return {
      ...restRes,
      'http.head': {
        status: upstreamHead.status,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value },
    };
  },
});
