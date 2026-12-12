import {
  bufferedScalarEncoder,
  COMMENT_KEEP_ALIVE,
  createEncodeStreamOrScalarHttpStage,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  formatOpenAIJsonDataEarlyError,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import { required } from '@floway-dev/pipeline';
import {
  eventFrame,
  openaiErrorPayloadMessage,
} from '@floway-dev/protocols/common';

export const encodeOpenAIAudioTranscriptionsHttpStage = createEncodeStreamOrScalarHttpStage('openaiAudioTranscriptions', {
  name: 'gateway:openai-audio-transcriptions:encode-http',
  needs: { stream: required<boolean>() },
  consumes: ['stream'],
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
  earlyStream: {
    protocol: 'openaiAudioTranscriptions',
    wantsStream: ({ stream }) => stream,
    formatErrorFrames: formatOpenAIJsonDataEarlyError,
  },
});
