import {
  jsonHttpBody,
  jsonResponseHeaders,
  renderOperationErrorResponse,
  type GatewayServices,
} from '../../../../common/index.ts';
import { completeOpenAIResponsesCompaction } from '../../lib/compact.ts';
import { wrapNonJsonOpenAIResponsesError } from '../../lib/encode-http.ts';
import { defineStep, required, service, type Result } from '@floway-dev/pipeline';
import type { SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const encodeOpenAIResponsesCompactHttpStage = defineStep({
  name: 'gateway:openai-responses-compact:encode-http',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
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
      'inbound.http.body': jsonHttpBody(completed),
    };
  },
});
