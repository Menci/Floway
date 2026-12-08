import type { OpenAICompletionsErrorEvent, OpenAICompletionsStreamEventEx } from './index.ts';
import {
  abortedProtocolStreamError,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamErr,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import { openaiErrorPayloadMessage } from '../common/openai-stream.ts';
import type { SseReadableFrame } from '../common/sse.ts';

export const openaiCompletionsErrorPayloadMessage = (value: unknown): string | null =>
  openaiErrorPayloadMessage(value);

export const isOpenAICompletionsErrorEvent = (
  event: unknown,
): event is OpenAICompletionsErrorEvent =>
  openaiCompletionsErrorPayloadMessage(event) !== null;

export interface DecodeOpenAICompletionsStreamOptions {
  signal?: AbortSignal | undefined;
}

export const decodeOpenAICompletionsStream = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeOpenAICompletionsStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAICompletionsStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal } = options;

  for await (const frame of decodeTargetStreamFrames<OpenAICompletionsStreamEventEx, TTransport>(
    frames,
    {
      protocol: 'OpenAI Completions',
      signal,
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') return;

    const event = frame.value.data;
    yield streamOk(event);
    if (isOpenAICompletionsErrorEvent(event)) return;
  }

  if (signal?.aborted) {
    yield streamErr(abortedProtocolStreamError(signal));
    return;
  }
  yield streamErr({
    kind: 'incomplete',
    message: 'OpenAI Completions stream ended without a [DONE] sentinel.',
  });
};
