import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { isOpenAIErrorPayload, openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  filterResponseHeaders,
  gatewayHttpSpaces,
  renderUpstreamErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseStream,
  type GatewayServices,
} from '../../../common/index.ts';
import { isStream, required } from '@floway-dev/pipeline';
import {
  eventFrame,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const encodeOpenAIAudioTranscriptionsHttpStage = gatewayHttpSpaces.openaiAudioTranscriptions.stage.step({
  name: 'gateway:openai-audio-transcriptions:encode-http',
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
    if (!isStream(value)) {
      return {
        ...rest,
        'http.head': {
          status: upstreamHead.status,
          headers: filterResponseHeaders(upstreamHead.headers),
        },
        'http.body': value,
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
      'http.head': {
        status: 200,
        headers: sseResponseHeaders(upstreamHead),
      },
      'http.body': sseHttpBody(sseStream),
    };
  },
});
