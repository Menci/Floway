import { isOpenAIChatCompletionsErrorEvent, openaiChatCompletionsErrorPayloadMessage } from './errors.ts';
import type { OpenAIChatCompletionsFinishReason, OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsStreamEventEx } from './index.ts';
import { isOpenAIChatCompletionsTerminalFinishReason } from './reassemble.ts';
import {
  abortedProtocolStreamError,
  decodeSSEFrames,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamErr,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import { isJsonObject } from '../common/json.ts';
import { parseTargetStreamFrames } from '../common/parse-events.ts';
import { parseSSEStream } from '../common/parse-sse.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '../common/sse.ts';

export interface ParseOpenAIChatCompletionsStreamOptions {
  signal?: AbortSignal | undefined;
}

export const parseOpenAIChatCompletionsStream = (
  body: ReadableStream<Uint8Array>,
  options: ParseOpenAIChatCompletionsStreamOptions = {},
): AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEvent>> => (async function* () {
  for await (const frame of parseTargetStreamFrames<OpenAIChatCompletionsStreamEvent>(parseSSEStream(body, options), {
    protocol: 'OpenAI Chat Completions',
  })) {
    if (frame.type === 'done') {
      yield doneFrame();
      return;
    }
    // Some upstreams report mid-stream failures via `{error: {message, type}}`
    // instead of an HTTP failure; bubble as a thrown Error so the target
    // boundary 502s.
    const errorMessage = openaiChatCompletionsErrorPayloadMessage(frame.data);
    if (errorMessage !== null) throw new Error(`Upstream OpenAI Chat Completions SSE error: ${errorMessage}`);
    yield eventFrame(frame.data);
  }
})();

export interface DecodeOpenAIChatCompletionsStreamOptions {
  signal?: AbortSignal | undefined;
  expectedChoices?: number | undefined;
}

export const decodeOpenAIChatCompletionsStream = async function* <TTransport = unknown>(
  bytes: AsyncIterable<StreamResult<Uint8Array, TTransport>>,
  options: DecodeOpenAIChatCompletionsStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIChatCompletionsStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal, expectedChoices = 1 } = options;
  const finishedChoices = new Set<number>();

  for await (const frame of decodeTargetStreamFrames<OpenAIChatCompletionsStreamEventEx, TTransport>(
    decodeSSEFrames(bytes, { signal }),
    {
      protocol: 'OpenAI Chat Completions',
      signal,
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') return;

    const event = frame.value.data;
    if (isOpenAIChatCompletionsErrorEvent(event)) {
      yield streamOk(event);
      return;
    }

    if (Array.isArray(event.choices)) {
      for (const choice of event.choices) {
        if (
          isJsonObject(choice)
          && isOpenAIChatCompletionsTerminalFinishReason(choice.finish_reason as OpenAIChatCompletionsFinishReason | null | undefined)
          && typeof choice.index === 'number'
          && Number.isInteger(choice.index)
          && choice.index >= 0
          && choice.index < expectedChoices
        ) {
          finishedChoices.add(choice.index);
        }
      }
    }

    yield streamOk(event);
  }

  if (finishedChoices.size === expectedChoices) return;
  if (signal?.aborted) {
    yield streamErr(abortedProtocolStreamError(signal));
    return;
  }
  yield streamErr({
    kind: 'incomplete',
    message: 'OpenAI Chat Completions stream ended before all choices finished.',
  });
};
