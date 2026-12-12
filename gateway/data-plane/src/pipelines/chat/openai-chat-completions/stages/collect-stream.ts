import {
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { ok } from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  openaiChatCompletionsErrorPayloadMessage,
  type OpenAIChatCompletionsResultEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';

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
        return protocolError(502, openaiInternalErrorPayload(cause));
      }
      return ok(accumulator.result());
    },
  };
};

export const collectOpenAIChatCompletionsStreamStage = createCollectStreamStage('openaiChatCompletions', {
  name: 'gateway:openai-chat-completions:collect-stream',
  createCollector: (_head, dump) => createOpenAIChatCompletionsCollector(dump),
  renderStreamError: cause => protocolError(502, openaiInternalErrorPayload(cause)),
});
