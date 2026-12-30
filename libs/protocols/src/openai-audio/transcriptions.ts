// OpenAI-compatible audio transcription request carrier and SSE stream decoder.
// The wire remains open so provider additions pass through unchanged while the
// gateway observes only the terminal event it needs.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L61780-L61924

import {
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  type StreamResult,
} from '../common/decode-stream.ts';
import {
  openaiErrorPayloadMessage,
  type HttpMultipartPart,
  type HttpRequestBody,
  type OpenAIErrorBodyEx,
  type SseFrame,
  type SseReadableFrame,
  type UploadedFile,
} from '../common/index.ts';
import { isJsonObject } from '@floway-dev/json-shared';

// Buffered multipart carrier for OpenAI-compatible audio transcription.
// Entries stay ordered and may repeat, matching FormData semantics. Uploaded
// files retain immutable bytes, filename, and media type so candidate retries
// serialize cleanly without reusing consumed bodies.

export interface OpenAIAudioTranscriptionFormEntry {
  readonly name: string;
  readonly value: string | UploadedFile;
}

export interface OpenAIAudioTranscriptionRequest {
  readonly entries: readonly OpenAIAudioTranscriptionFormEntry[];
}

type OpenAIAudioTranscriptionModelField =
  | { readonly type: 'replace'; readonly value: string }
  | { readonly type: 'omit' };

const buildOpenAIAudioTranscriptionBody = (
  request: OpenAIAudioTranscriptionRequest,
  modelField: OpenAIAudioTranscriptionModelField,
): HttpRequestBody => {
  const parts: HttpMultipartPart[] = [];
  for (const entry of request.entries) {
    if (entry.name !== 'model') {
      parts.push(entry);
    }
  }
  if (modelField.type === 'replace') {
    parts.push({ name: 'model', value: modelField.value });
  }
  return { kind: 'multipart', parts };
};

export const serializeModelFieldOpenAIAudioTranscriptionRequest = (
  request: OpenAIAudioTranscriptionRequest,
  model: string,
): HttpRequestBody => buildOpenAIAudioTranscriptionBody(request, { type: 'replace', value: model });

export const serializeModelPathOpenAIAudioTranscriptionRequest = (
  request: OpenAIAudioTranscriptionRequest,
): HttpRequestBody => buildOpenAIAudioTranscriptionBody(request, { type: 'omit' });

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
  isJsonObject(event)
  && event.type === 'transcript.text.done'
  && typeof event.text === 'string';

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
