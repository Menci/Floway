import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  renderUpstreamErrorResponse,
  wrapNonJsonApiError,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const encodeAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:encode-http',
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
        wrapNonJson: wrapNonJsonApiError,
      });
      return {
        ...rest,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value } = response.value;
    return {
      ...rest,
      'http.head': {
        status: upstreamHead.status,
        headers: filterResponseHeaders(upstreamHead.headers),
      },
      'http.body': value,
    };
  },
});
