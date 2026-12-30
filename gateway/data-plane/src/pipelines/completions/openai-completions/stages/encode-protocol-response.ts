import {
  createEncodeProtocolResponseStage,
  SSE_COMMENT_KEEP_ALIVE_FRAME,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import { required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseFrame,
} from '@floway-dev/protocols/common';
import {
  isOpenAICompletionsErrorEvent,
  type OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';

const DONE_FRAME = sseFrame('[DONE]');

export const encodeOpenAICompletionsResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-completions:encode-protocol-response',
  needs: { includeUsage: required<boolean>() },
  wrapNonJson: wrapNonJsonApiError,
  stream: {
    kind: 'sse',
    keepAliveFrame: SSE_COMMENT_KEEP_ALIVE_FRAME,
    createHandlers: ({ includeUsage }) => {
      let sawErrorEvent = false;
      return {
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Completions SSE response',
        onEvent: (event: OpenAICompletionsStreamEventEx, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAICompletionsErrorEvent(event)) {
            sawErrorEvent = true;
            producer.services.dump?.failed('Upstream SSE reported an error');
            return [sseFrame(JSON.stringify(event))];
          }
          if (!includeUsage && isOpenAIUsageOnlyEventShape(event)) {
            return [];
          }
          return [sseFrame(JSON.stringify(event))];
        },
        onEof: producer => {
          if (sawErrorEvent) return [];
          producer.services.dump?.frame(doneFrame());
          return [DONE_FRAME];
        },
        onError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
      };
    },
  },
});
