import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  encodeOpenAISseFailure,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  createEncodeDualModeChatHttpStage,
  type StreamCollector,
} from '../../common/index.ts';
import { renderOpenAIChatCompletionsError } from '../lib/encode-http.ts';
import { required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  sseCommentFrame,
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

const KEEP_ALIVE_FRAME: SseWritableFrame = sseCommentFrame('keepalive');
const DONE_FRAME: SseWritableFrame = sseFrame('[DONE]');

const createOpenAIChatCompletionsCollector = (
  dump: GatewayServices['dump'],
): StreamCollector<OpenAIChatCompletionsStreamEventEx, OpenAIChatCompletionsResultEx> => {
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  let errorMessage: string | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorMessage !== null) return { kind: 'continue' };
      const msg = openaiChatCompletionsErrorPayloadMessage(event);
      if (msg !== null) {
        errorMessage = msg;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorMessage !== null) {
        const cause = new Error(`Upstream OpenAI Chat Completions SSE error: ${errorMessage}`);
        dump?.failed(cause);
        return {
          kind: 'error',
          error: renderOpenAIChatCompletionsError({
            kind: 'protocol',
            head: { status: 502, headers: [] },
            error: openaiInternalErrorPayload(toInternalDebugError(cause)),
          }),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeOpenAIChatCompletionsHttpStage = createEncodeDualModeChatHttpStage('openaiChatCompletions', {
  name: 'gateway:openai-chat-completions:encode-http',
  needs: { includeUsage: required<boolean>() },
  consumes: ['includeUsage'],
  renderError: renderOpenAIChatCompletionsError,
  createCollector: (_head, dump) => createOpenAIChatCompletionsCollector(dump),
  renderStreamError: cause => renderOpenAIChatCompletionsError({
    kind: 'protocol',
    head: { status: 502, headers: [] },
    error: openaiInternalErrorPayload(toInternalDebugError(cause)),
  }),
  createSseHandlers: ({ includeUsage }) => {
    let sawErrorEvent = false;
    return {
      keepAliveFrame: KEEP_ALIVE_FRAME,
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
});
