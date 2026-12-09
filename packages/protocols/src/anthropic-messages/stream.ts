import type { AnthropicMessagesStreamEventEx } from './index.ts';
import {
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  streamOk,
  type StreamResult,
} from '../common/decode-stream.ts';
import type { SseFrame, SseReadableFrame } from '../common/sse.ts';

export interface DecodeAnthropicMessagesStreamOptions {
  signal?: AbortSignal | undefined;
  onSseFrame?: (frame: SseFrame) => void;
}

export const decodeAnthropicMessagesStream = async function* <TTransport = unknown>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransport>>,
  options: DecodeAnthropicMessagesStreamOptions = {},
): AsyncGenerator<StreamResult<AnthropicMessagesStreamEventEx, ProtocolStreamError<TTransport>>, void, void> {
  const { signal, onSseFrame } = options;

  for await (const frame of decodeTargetStreamFrames<AnthropicMessagesStreamEventEx, TTransport>(
    frames,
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
