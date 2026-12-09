import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonHttpBody,
  jsonResponseHeaders,
  protocolErrorResponse,
  renderOperationErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  defineStep,
  isStream,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseCommentFrame,
  sseFrame,
  type OpenAIErrorBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  OperationErrorResponse,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
const DONE_FRAME = sseFrame('[DONE]');

const openaiCompletionsGatewayError = (
  status: number,
  message: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(status, { error: { message, type: 'invalid_request_error' } });

export const openaiCompletionsMissingModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  openaiCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiCompletionsUnsupportedModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  openaiCompletionsGatewayError(400, `Model ${modelId} does not support the /completions endpoint.`);

export const openaiCompletionsPanicResponse = (error: unknown): Response =>
  Response.json(openaiInternalErrorPayload(toInternalDebugError(error)), { status: 502 });

const encodeOpenAISseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = openaiInternalErrorPayload(toInternalDebugError(error));
  dump?.frame(eventFrame(payload));
  return sseFrame(JSON.stringify(payload));
};

export const encodeOpenAICompletionsHttpStage = defineStep({
  name: 'gateway:openai-completions:encode-http',
  services: service<GatewayServices>(),
  request: {
    needs: { delivery: required<{ readonly includeUsageChunk: boolean }>() },
    consumes: ['delivery'],
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiCompletions'>, UpstreamOperationError<'openaiCompletions'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required<HttpResponseHead>(),
      'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
    },
  },
  execute: async (req, scope) => {
    const { delivery, ...nextReq } = req;
    const res = await scope.next(nextReq);
    const { response, 'outbound.http.head': headResult, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(headResult, response.error, {
        wrapNonJson: (text, status) => ({
          error: {
            message: text.trim() || `Upstream returned HTTP ${status}.`,
            type: 'api_error',
          },
        }),
      });
      return {
        ...restRes,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:openai-completions:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const value = response.value;
    if (!isStream(value)) {
      return {
        ...restRes,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': jsonHttpBody(value),
      };
    }

    const sseStream = wrapSseStream(scope, value, () => {
      let sawErrorEvent = false;
      return {
        keepAliveFrame: KEEP_ALIVE_FRAME,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Completions SSE response',
        onEvent: (event, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAICompletionsErrorEvent(event)) {
            sawErrorEvent = true;
            producer.services.dump?.failed('Upstream SSE reported an error');
            return [sseFrame(JSON.stringify(event))];
          }
          if (!delivery.includeUsageChunk && isOpenAIUsageOnlyEventShape(event)) {
            return [];
          }
          return [sseFrame(JSON.stringify(event))];
        },
        onEof: producer => {
          if (sawErrorEvent) return [];
          producer.services.dump?.frame(doneFrame());
          return [DONE_FRAME];
        },
        onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
        onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
      };
    });

    return {
      ...restRes,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: sseResponseHeaders(upstreamHead),
      },
      'inbound.http.body': sseHttpBody(sseStream),
    };
  },
});
