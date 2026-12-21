import {
  abortedProtocolStreamError,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamErr,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import type { SseReadableFrame } from '../common/sse.ts';
import { isOpenAIChatCompletionsErrorEvent } from './errors.ts';
import type { OpenAIChatCompletionsFinishReason, OpenAIChatCompletionsStreamEventEx } from './index.ts';
import { isOpenAIChatCompletionsTerminalFinishReason } from './reassemble.ts';
import { isJsonObject } from '@floway-dev/json-shared';

export interface DecodeOpenAIChatCompletionsStreamOptions {
  signal?: AbortSignal | undefined;
  expectedChoices?: number | undefined;
}

export const decodeOpenAIChatCompletionsStream = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeOpenAIChatCompletionsStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIChatCompletionsStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal, expectedChoices = 1 } = options;
  const finishedChoices = new Set<number>();

  for await (const frame of decodeTargetStreamFrames<OpenAIChatCompletionsStreamEventEx, TTransport>(
    frames,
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
