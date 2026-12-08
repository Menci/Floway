import type { UploadedFile } from './multipart.ts';
import type { HttpMultipartPart, HttpRequestBody } from '../pipeline/http.ts';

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
    if (entry.name === 'model') {
      if (modelField.type === 'replace') parts.push({ name: entry.name, value: modelField.value });
    } else {
      parts.push(entry);
    }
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
