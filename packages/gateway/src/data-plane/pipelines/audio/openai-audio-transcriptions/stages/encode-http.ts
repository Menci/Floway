import {
  bufferedScalarEncoder,
  COMMENT_KEEP_ALIVE,
  createEncodeStreamOrScalarHttpStage,
  openaiEarlyStreamPolicy,
  type EarlyStreamRoutePolicy,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import {
  eventFrame,
  isJsonObject,
  openaiErrorPayloadMessage,
  type HttpRequestBody,
} from '@floway-dev/protocols/common';

export const encodeOpenAIAudioTranscriptionsHttpStage = createEncodeStreamOrScalarHttpStage('openaiAudioTranscriptions', {
  name: 'gateway:openai-audio-transcriptions:encode-http',
  wrapNonJson: wrapNonJsonApiError,
  encodeScalar: bufferedScalarEncoder,
  // Transcriptions SSE always opens with HTTP 200 regardless of upstream 2xx status.
  sseStatus: 200,
  createSseHandlers: () => ({
    keepAliveFrame: COMMENT_KEEP_ALIVE,
    panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
    onEvent: ({ frame, event }, producer) => {
      producer.services.dump?.frame(eventFrame(event));
      if (openaiErrorPayloadMessage(event) !== null) {
        producer.services.dump?.failed('Upstream SSE reported an error');
      }
      return [frame];
    },
    onStreamError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
    onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
  }),
});

const isAudioStreamRequest = (_url: string, body: HttpRequestBody): boolean => {
  if (body.kind === 'json') return isJsonObject(body.value) && body.value.stream === true;
  if (body.kind === 'multipart') {
    return body.parts.some(part => part.name === 'stream' && part.value === 'true');
  }
  return false;
};

export const openaiAudioTranscriptionsEarlyStream: EarlyStreamRoutePolicy = openaiEarlyStreamPolicy(
  'openaiAudioTranscriptions',
  isAudioStreamRequest,
);
