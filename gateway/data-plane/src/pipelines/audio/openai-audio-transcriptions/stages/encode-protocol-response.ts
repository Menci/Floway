import {
  createEncodeProtocolResponseStage,
  SSE_COMMENT_KEEP_ALIVE_FRAME,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import {
  eventFrame,
  openaiErrorPayloadMessage,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import type { OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';

export const encodeOpenAIAudioTranscriptionsResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-audio-transcriptions:encode-protocol-response',
  wrapNonJson: wrapNonJsonApiError,
  encodeScalar: (body: BufferedHttpBody) => body,
  stream: {
    kind: 'sse',
    // Transcriptions SSE always opens with HTTP 200 regardless of upstream 2xx status.
    sseStatus: 200,
    keepAliveFrame: SSE_COMMENT_KEEP_ALIVE_FRAME,
    createHandlers: () => ({
      panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
      onEvent: ({ frame, event }: OpenAIAudioTranscriptionStreamItem, producer) => {
        producer.services.dump?.frame(eventFrame(event));
        if (openaiErrorPayloadMessage(event) !== null) {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        return [frame];
      },
      onError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
    }),
  },
});
