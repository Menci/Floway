import type { AnthropicMessagesStreamEventEx } from './index.ts';
import {
  decodeSSEFrames,
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import { parseTargetStreamFrames } from '../common/parse-events.ts';
import { parseSSEStream } from '../common/parse-sse.ts';
import { doneFrame, eventFrame, type ProtocolFrame, type SseFrame } from '../common/sse.ts';

export interface ParseAnthropicMessagesStreamOptions {
  signal?: AbortSignal | undefined;
  onSseFrame?: (frame: SseFrame) => void;
}

export const parseAnthropicMessagesStream = (
  body: ReadableStream<Uint8Array>,
  options: ParseAnthropicMessagesStreamOptions = {},
): AsyncGenerator<ProtocolFrame<AnthropicMessagesStreamEventEx>> => (async function* () {
  const rawFrames = (async function* () {
    for await (const frame of parseSSEStream(body, options)) {
      if (frame.type === 'sse') options.onSseFrame?.(frame);
      yield frame;
    }
  })();
  for await (const frame of parseTargetStreamFrames<AnthropicMessagesStreamEventEx>(rawFrames, {
    protocol: 'Anthropic Messages',
    malformedJsonEventName: 'message',
  })) {
    if (frame.type === 'done') {
      yield doneFrame();
      return;
    }
    yield eventFrame(frame.data);
  }
})();

export interface DecodeAnthropicMessagesStreamOptions {
  signal?: AbortSignal | undefined;
  onSseFrame?: (frame: SseFrame) => void;
}

export const decodeAnthropicMessagesStream = async function* <TTransport = unknown>(
  bytes: AsyncIterable<StreamResult<Uint8Array, TTransport>>,
  options: DecodeAnthropicMessagesStreamOptions = {},
): AsyncGenerator<StreamResult<AnthropicMessagesStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal, onSseFrame } = options;

  for await (const frame of decodeTargetStreamFrames<AnthropicMessagesStreamEventEx, TTransport>(
    decodeSSEFrames(bytes, { signal }),
    {
      protocol: 'Anthropic Messages',
      malformedJsonEventName: 'message',
      signal,
      ...(onSseFrame === undefined ? {} : { onSseFrame }),
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') return;

    const event = frame.value.data;
    yield streamOk(event);
    if (event.type === 'message_stop' || event.type === 'error') return;
  }
};
