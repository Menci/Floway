import { isOpenAIErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  bufferedScalarEncoder,
  createEncodeStreamOrScalarHttpStage,
  encodeOpenAISseFailure,
} from '../../../common/index.ts';
import {
  eventFrame,
  sseCommentFrame,
} from '@floway-dev/protocols/common';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const encodeOpenAIAudioTranscriptionsHttpStage = createEncodeStreamOrScalarHttpStage('openaiAudioTranscriptions', {
  name: 'gateway:openai-audio-transcriptions:encode-http',
  encodeScalar: bufferedScalarEncoder,
  createSseHandlers: () => ({
    keepAliveFrame: KEEP_ALIVE_FRAME,
    panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
    onEvent: ({ frame, event }, producer) => {
      producer.services.dump?.frame(eventFrame(event));
      if (isOpenAIErrorPayload(event)) {
        producer.services.dump?.failed('Upstream SSE reported an error');
      }
      return [frame];
    },
    onStreamError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
    onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
  }),
});
