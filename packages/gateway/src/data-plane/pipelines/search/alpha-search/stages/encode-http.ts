import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  renderUpstreamErrorResponse,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

const wrapNonJsonError = (text: string, status: number) => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

export const encodeAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:encode-http',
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
    const { 'upstream.head': upstreamHead, response, ...rest } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        head: upstreamHead,
        wrapNonJson: wrapNonJsonError,
      });
      return {
        ...rest,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    return {
      ...rest,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: filterResponseHeaders(upstreamHead?.headers ?? []),
      },
      'http.body': response.value,
    };
  },
});
