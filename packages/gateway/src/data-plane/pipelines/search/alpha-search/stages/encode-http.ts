import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  renderOperationErrorResponse,
  wrapNonJsonApiError,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const encodeAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:encode-http',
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
        wrapNonJson: wrapNonJsonApiError,
      });
      return {
        ...rest,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:alpha-search:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    return {
      ...rest,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: filterResponseHeaders(upstreamHead.headers),
      },
      'inbound.http.body': response.value,
    };
  },
});
