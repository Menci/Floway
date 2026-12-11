import {
  createEncodeStreamOrScalarHttpStage,
  encodeOpenAISseFailure,
  jsonScalarEncoder,
} from '../../../common/index.ts';
import {
  eventFrame,
  sseCommentFrame,
} from '@floway-dev/protocols/common';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const encodeOpenAIImagesHttpStage = createEncodeStreamOrScalarHttpStage('openaiImagesGenerations', {
  name: 'gateway:openai-images:encode-http',
  encodeScalar: jsonScalarEncoder,
  createSseHandlers: () => ({
    keepAliveFrame: KEEP_ALIVE_FRAME,
    panicLogMessage: 'Mid-stream panic while encoding OpenAI Images SSE',
    onEvent: ({ frame, event }, producer) => {
      producer.services.dump?.frame(eventFrame(event));
      if (isOpenAIImagesErrorEvent(event)) {
        producer.services.dump?.failed('Upstream SSE reported an error');
      }
      return [frame];
    },
    onStreamError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
    onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
  }),
});
