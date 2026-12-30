// OpenAI-compatible text-to-speech (`POST /v1/audio/speech`) request,
// streaming types, and stream decoders. Request parameters stay open so
// provider-specific voices, audio formats, and stream modes forward verbatim.
// https://github.com/openai/openai-node/blob/096a624208e32de2225483617753695bb11c5768/src/resources/audio/speech.ts#L61-L137
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L61181-L61251

import {
  abortedProtocolStreamError,
  decodeTargetStreamFrames,
  streamErr,
  streamOk,
  type ProtocolStreamError,
  type StreamResult,
} from '../common/decode-stream.ts';
import {
  openaiErrorPayloadMessage,
  type OpenAIErrorBodyEx,
  type SseFrame,
  type SseReadableFrame,
} from '../common/index.ts';
import { isJsonObject, type MaybeRaw } from '@floway-dev/json-shared';

export type OpenAIAudioSpeechVoice = string | {
  id: string;
  [key: string]: unknown;
};

export interface OpenAIAudioSpeechPayload {
  input: string;
  voice?: OpenAIAudioSpeechVoice;
  instructions?: string;
  response_format?: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm' | (string & {});
  speed?: MaybeRaw<number>;
  stream_format?: 'sse' | 'audio' | (string & {});
  [key: string]: unknown;
}

export interface OpenAIAudioSpeechStreamEvent {
  type: string;
  [key: string]: unknown;
}

export interface OpenAIAudioSpeechDeltaEvent extends OpenAIAudioSpeechStreamEvent {
  type: 'speech.audio.delta';
  audio: string;
}

export interface OpenAIAudioSpeechDoneEvent extends OpenAIAudioSpeechStreamEvent {
  type: 'speech.audio.done';
  usage?: {
    input_tokens?: MaybeRaw<number>;
    output_tokens?: MaybeRaw<number>;
    total_tokens?: MaybeRaw<number>;
    [key: string]: unknown;
  };
}

export interface OpenAIAudioSpeechSseItem {
  readonly kind: 'sse';
  readonly frame: SseFrame;
  readonly event: OpenAIAudioSpeechStreamEvent | OpenAIErrorBodyEx;
}

export interface OpenAIAudioSpeechAudioChunkItem {
  readonly kind: 'audio';
  readonly chunk: Uint8Array;
}

export type OpenAIAudioSpeechStreamItem =
  | OpenAIAudioSpeechSseItem
  | OpenAIAudioSpeechAudioChunkItem;

export const isOpenAIAudioSpeechDeltaEvent = (event: unknown): event is OpenAIAudioSpeechDeltaEvent =>
  isJsonObject(event)
  && event.type === 'speech.audio.delta'
  && typeof event.audio === 'string';

export const isOpenAIAudioSpeechDoneEvent = (event: unknown): event is OpenAIAudioSpeechDoneEvent =>
  isJsonObject(event)
  && event.type === 'speech.audio.done';

export interface DecodeOpenAIAudioSpeechStreamOptions {
  readonly signal?: AbortSignal;
}

export const decodeOpenAIAudioSpeechStream = async function* <TTransportError>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransportError>>,
  options: DecodeOpenAIAudioSpeechStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIAudioSpeechSseItem, ProtocolStreamError<TTransportError>>, void, void> {
  const { signal } = options;
  for await (const frame of decodeTargetStreamFrames<OpenAIAudioSpeechSseItem['event'], TTransportError>(
    frames,
    {
      protocol: 'OpenAI Audio Speech',
      ...(signal === undefined ? {} : { signal }),
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') break;
    if (frame.value.type !== 'sse-json') continue;

    const event = frame.value.data;
    yield streamOk({ kind: 'sse', frame: frame.value.frame, event });
    if (openaiErrorPayloadMessage(event) !== null || isOpenAIAudioSpeechDoneEvent(event)) {
      return;
    }
  }

  if (signal?.aborted) {
    yield streamErr(abortedProtocolStreamError(signal));
    return;
  }
  yield streamErr({
    kind: 'incomplete',
    message: 'OpenAI Audio Speech stream ended without a speech.audio.done event.',
  });
};

export const decodeOpenAIAudioSpeechBytesStream = async function* <TTransportError>(
  chunks: AsyncIterable<StreamResult<Uint8Array, TTransportError>>,
  options: DecodeOpenAIAudioSpeechStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIAudioSpeechAudioChunkItem, ProtocolStreamError<TTransportError>>, void, void> {
  const { signal } = options;
  if (signal?.aborted) {
    yield streamErr(abortedProtocolStreamError(signal));
    return;
  }

  for await (const item of chunks) {
    if (!item.ok) {
      yield streamErr(signal?.aborted
        ? abortedProtocolStreamError(signal)
        : { kind: 'transport', error: item.error });
      return;
    }
    if (signal?.aborted) {
      yield streamErr(abortedProtocolStreamError(signal));
      return;
    }
    if (item.value.byteLength > 0) {
      yield streamOk({ kind: 'audio', chunk: item.value });
    }
  }
};
