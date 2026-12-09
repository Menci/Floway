import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  isStream,
  required,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import {
  jsonUpstreamError,
  type UpstreamError,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');
const DONE_FRAME = sseFrame('[DONE]');

const openaiCompletionsGatewayError = (status: number, message: string): UpstreamError =>
  jsonUpstreamError('rejected', status, { error: { message, type: 'invalid_request_error' } });

export const openaiCompletionsMissingModelError = (modelId: string): UpstreamError =>
  openaiCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiCompletionsUnsupportedModelError = (modelId: string): UpstreamError =>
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

export const encodeOpenAICompletionsHttpStage = gatewayHttpSpaces.openaiCompletions.stage.step({
  name: 'gateway:openai-completions:encode-http',
  request: {
    needs: { delivery: required },
    consumes: ['delivery'],
  },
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
    const { delivery, ...nextReq } = req;
    const res = await scope.next(nextReq);
    const { response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        wrapNonJson: (text, status) => ({
          error: {
            message: text.trim() || `Upstream returned HTTP ${status}.`,
            type: 'api_error',
          },
        }),
      });
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value } = response.value;
    if (!isStream(value)) {
      return {
        ...restRes,
        'http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'http.body': { kind: 'json', value },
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
      'http.head': {
        status: upstreamHead.status,
        headers: sseResponseHeaders(upstreamHead),
      },
      'http.body': sseHttpBody(sseStream),
    };
  },
});
