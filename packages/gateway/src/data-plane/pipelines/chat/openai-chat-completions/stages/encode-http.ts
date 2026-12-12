import {
  COMMENT_KEEP_ALIVE,
  createEncodeDualModeHttpStage,
  jsonRenderedHttpError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  formatOpenAIJsonDataEarlyError,
  openaiInternalErrorPayload,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import { err, ok, required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  isOpenAIChatCompletionsErrorEvent,
  openaiChatCompletionsErrorPayloadMessage,
  openaiChatCompletionsProtocolFrameToSSEFrame,
  type OpenAIChatCompletionsResultEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';

const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

const createOpenAIChatCompletionsCollector = (
  dump: GatewayServices['dump'],
): StreamCollector<OpenAIChatCompletionsStreamEventEx, OpenAIChatCompletionsResultEx> => {
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  let errorMessage: string | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorMessage !== null) return;
      const msg = openaiChatCompletionsErrorPayloadMessage(event);
      if (msg !== null) {
        errorMessage = msg;
        return;
      }
      accumulator.accept(event);
    },
    finish: () => {
      if (errorMessage !== null) {
        const cause = new Error(`Upstream OpenAI Chat Completions SSE error: ${errorMessage}`);
        dump?.failed(cause);
        return err(jsonRenderedHttpError(502, openaiInternalErrorPayload(cause)));
      }
      return ok(accumulator.result());
    },
  };
};

export const encodeOpenAIChatCompletionsHttpStage = createEncodeDualModeHttpStage('openaiChatCompletions', {
  name: 'gateway:openai-chat-completions:encode-http',
  needs: { includeUsage: required<boolean>() },
  consumes: ['includeUsage'],
  wrapNonJson: wrapNonJsonApiError,
  createCollector: (_head, dump) => createOpenAIChatCompletionsCollector(dump),
  renderStreamError: cause => jsonRenderedHttpError(502, openaiInternalErrorPayload(cause)),
  createSseHandlers: ({ includeUsage }) => {
    let sawErrorEvent = false;
    return {
      keepAliveFrame: COMMENT_KEEP_ALIVE,
      panicLogMessage: 'Mid-stream panic while encoding OpenAI Chat Completions SSE response',
      onEvent: (event, producer) => {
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
      onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
      onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
    };
  },
  earlyStream: {
    protocol: 'openaiChatCompletions',
    formatErrorFrames: formatOpenAIJsonDataEarlyError,
  },
});
