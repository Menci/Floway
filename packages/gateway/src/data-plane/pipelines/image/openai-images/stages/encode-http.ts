import {
  createEncodeStreamOrScalarHttpStage,
  jsonScalarEncoder,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import {
  eventFrame,
  sseCommentFrame,
} from '@floway-dev/protocols/common';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { PROTOCOL_OPS } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const createEncodeOpenAIImagesHttpStage = (
  op: 'openaiImagesGenerations' | 'openaiImagesEdits',
) =>
  createEncodeStreamOrScalarHttpStage(op, {
    name: `gateway:${PROTOCOL_OPS[op].slug}:encode-http`,
    wrapNonJson: wrapNonJsonApiError,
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
