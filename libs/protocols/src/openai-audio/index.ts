// OpenAI-compatible audio transcription stream terminal. The wire remains open
// so provider additions pass through unchanged while the gateway observes only
// the terminal event it needs.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L61780-L61924

import {
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  type StreamResult,
} from '../common/decode-stream.ts';
import {
  openaiErrorPayloadMessage,
  type OpenAIErrorBodyEx,
  type SseFrame,
  type SseReadableFrame,
} from '../common/index.ts';

export {
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  serializeModelPathOpenAIAudioTranscriptionRequest,
  type OpenAIAudioTranscriptionFormEntry,
  type OpenAIAudioTranscriptionRequest,
} from './request.ts';

export interface OpenAIAudioTranscriptionStreamEvent {
  type: string;
  [key: string]: unknown;
}

export interface OpenAIAudioTranscriptionDoneEvent extends OpenAIAudioTranscriptionStreamEvent {
  type: 'transcript.text.done';
  text: string;
}

export interface OpenAIAudioTranscriptionStreamItem {
  readonly frame: SseFrame;
  readonly event: OpenAIAudioTranscriptionStreamEvent | OpenAIErrorBodyEx;
}

export const isOpenAIAudioTranscriptionDoneEvent = (event: unknown): event is OpenAIAudioTranscriptionDoneEvent =>
  typeof event === 'object'
  && event !== null
  && (event as { type?: unknown }).type === 'transcript.text.done'
  && typeof (event as { text?: unknown }).text === 'string';

export interface DecodeOpenAIAudioTranscriptionsStreamOptions {
  readonly signal?: AbortSignal;
}

export const decodeOpenAIAudioTranscriptionsStream = async function* <TTransportError>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransportError>>,
  options: DecodeOpenAIAudioTranscriptionsStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError<TTransportError>>, void, void> {
  const { signal } = options;
  for await (const frame of decodeTargetStreamFrames<OpenAIAudioTranscriptionStreamItem['event'], TTransportError>(
    frames,
    {
      protocol: 'OpenAI Audio Transcriptions',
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
    yield { ok: true, value: { frame: frame.value.frame, event } };
    if (openaiErrorPayloadMessage(event) !== null || isOpenAIAudioTranscriptionDoneEvent(event)) {
      return;
    }
  }

  if (signal?.aborted) {
    yield {
      ok: false,
      error: signal.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: signal.reason },
    };
    return;
  }
  yield {
    ok: false,
    error: {
      kind: 'incomplete',
      message: 'OpenAI Transcriptions stream ended without a transcript.text.done event.',
    },
  };
};
