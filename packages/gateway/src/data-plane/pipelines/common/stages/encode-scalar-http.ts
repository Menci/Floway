import { filterResponseHeaders, renderOperationErrorResponse } from '../lib/errors.ts';
import { jsonHttpBody, jsonResponseHeaders, wrapNonJsonApiError } from '../lib/http-encode.ts';
import { defineStep, isStream, required, type Result } from '@floway-dev/pipeline';
import type { BufferedHttpBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
} from '@floway-dev/upstream';

export interface EncodeJsonHttpStageOptions {
  readonly name?: string;
  readonly wrapNonJson?: (text: string, status: number) => unknown;
}

const ENCODE_BUFFERED_HTTP_STAGE_NAME = 'gateway:encode-buffered-http';

export const encodeBufferedHttpStage = defineStep({
  name: ENCODE_BUFFERED_HTTP_STAGE_NAME,
  response: {
    needs: {
      response: required<Result<BufferedHttpBody, OperationError<unknown>>>(),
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
      throw new Error(`${ENCODE_BUFFERED_HTTP_STAGE_NAME}: successful response arrived without outbound.http.head`);
    }

    const upstreamHead = headResult.value;
    const body = response.value;
    return {
      ...rest,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: body.kind === 'json'
          ? jsonResponseHeaders(upstreamHead)
          : filterResponseHeaders(upstreamHead.headers),
      },
      'inbound.http.body': body,
    };
  },
});

export const createEncodeJsonHttpStage = (options?: EncodeJsonHttpStageOptions) => {
  const stageName = options?.name ?? 'gateway:encode-json-http';
  const wrapNonJson = options?.wrapNonJson ?? wrapNonJsonApiError;

  return defineStep({
    name: stageName,
    response: {
      needs: {
        response: required<Result<unknown, OperationError<unknown>>>(),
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
        const rendered = renderOperationErrorResponse(headResult, response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`${stageName}: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const value = response.value;
      if (isStream(value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      return {
        ...rest,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(value),
      };
    },
  });
};
