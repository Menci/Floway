import {
  createEncodeInboundProtocolResponseStage,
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
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  openaiChatCompletionsProtocolFrameToSSEFrame,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';

const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

export const encodeOpenAIChatCompletionsResponseStage = createEncodeInboundProtocolResponseStage({
  name: 'gateway:openai-chat-completions:encode-protocol-response',
  needs: { includeUsage: required<boolean>() },
  consumes: ['includeUsage'],
  wrapNonJson: wrapNonJsonApiError,
  stream: {
    kind: 'sse',
    keepAliveFrame: SSE_COMMENT_KEEP_ALIVE_FRAME,
    createHandlers: ({ includeUsage }) => {
      let sawErrorEvent = false;
      return {
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Chat Completions SSE response',
        onEvent: (event: OpenAIChatCompletionsStreamEventEx, producer) => {
          const frame = eventFrame(event);
          producer.services.dump?.frame(frame);
          if (isOpenAIChatCompletionsErrorEvent(event)) {
            sawErrorEvent = true;
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          const sse = openaiChatCompletionsProtocolFrameToSSEFrame(frame, {
            includeUsageChunk: includeUsage,
          });
          return sse === null ? [] : [sse];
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
