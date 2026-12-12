import { createEncodeProtocolResponseStage } from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import { PROTOCOL_OPS } from '@floway-dev/upstream';

export const createEncodeOpenAIImagesResponseStage = (
  op: 'openaiImagesGenerations' | 'openaiImagesEdits',
) =>
  createEncodeProtocolResponseStage({
    name: `gateway:${PROTOCOL_OPS[op].slug}:encode-protocol-response`,
    wrapNonJson: wrapNonJsonApiError,
    createSseHandlers: () => ({
      panicLogMessage: 'Mid-stream panic while encoding OpenAI Images SSE',
      onEvent: ({ frame, event }: OpenAIImagesStreamItem, producer) => {
        producer.services.dump?.frame(eventFrame(event));
        if (isOpenAIImagesErrorEvent(event)) {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        return [frame];
      },
      onError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
    }),
  });
