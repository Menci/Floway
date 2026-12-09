import {
  filterResponseHeaders,
  renderOperationErrorResponse,
  wrapNonJsonApiError,
} from '../../../common/index.ts';
import { defineStep, required, type Result } from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const encodeAlphaSearchHttpStage = defineStep({
  name: 'gateway:alpha-search:encode-http',
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'alphaSearch'>, UpstreamOperationError<'alphaSearch'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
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
