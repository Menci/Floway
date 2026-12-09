import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { isOpenAIErrorPayload, openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  filterResponseHeaders,
  renderOperationErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapNonJsonApiError,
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
  eventFrame,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  HttpResponseBody,
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const encodeOpenAIAudioTranscriptionsHttpStage = defineStep({
  name: 'gateway:openai-audio-transcriptions:encode-http',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiAudioTranscriptions'>, UpstreamOperationError<'openaiAudioTranscriptions'>>>(),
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
      throw new Error('gateway:openai-audio-transcriptions:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const value = response.value;
    if (!isStream(value)) {
      return {
        ...rest,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: filterResponseHeaders(upstreamHead.headers),
        },
        'inbound.http.body': value,
      };
    }

    const encodeFailure = (
      error: unknown,
      producer: { readonly services: GatewayServices },
    ): readonly SseWritableFrame[] => {
      const payload = openaiInternalErrorPayload(toInternalDebugError(error));
      producer.services.dump?.frame(eventFrame(payload));
      return [sseFrame(JSON.stringify(payload))];
    };

    const sseStream = wrapSseStream(scope, value, () => ({
      keepAliveFrame: KEEP_ALIVE_FRAME,
      panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
      onEvent: ({ frame, event }, producer) => {
        producer.services.dump?.frame(eventFrame(event));
        if (isOpenAIErrorPayload(event)) {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        return [frame];
      },
      onStreamError: (error, producer) => encodeFailure(error, producer),
      onPanic: (panic, producer) => encodeFailure(panic, producer),
    }));

    return {
      ...rest,
      'inbound.http.head': {
        status: 200,
        headers: sseResponseHeaders(upstreamHead),
      },
      'inbound.http.body': sseHttpBody(sseStream),
    };
  },
});
