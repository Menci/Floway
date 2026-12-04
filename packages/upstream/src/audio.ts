import { encodeMultipartFormData, type MultipartFormEntry, type SerializedHttpBody, type UploadedFile } from './multipart.ts';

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

const serializeOpenAIAudioTranscriptionRequest = (
  request: OpenAIAudioTranscriptionRequest,
  modelField: OpenAIAudioTranscriptionModelField,
): SerializedHttpBody => {
  const entries: MultipartFormEntry[] = [];
  for (const entry of request.entries) {
    if (entry.name === 'model') {
      if (modelField.type === 'replace') entries.push({ name: entry.name, value: modelField.value });
    } else {
      entries.push(entry);
    }
  }
  return encodeMultipartFormData(entries);
};

export const serializeModelFieldOpenAIAudioTranscriptionRequest = (
  request: OpenAIAudioTranscriptionRequest,
  model: string,
): SerializedHttpBody => serializeOpenAIAudioTranscriptionRequest(request, { type: 'replace', value: model });

export const serializeModelPathOpenAIAudioTranscriptionRequest = (
  request: OpenAIAudioTranscriptionRequest,
): SerializedHttpBody => serializeOpenAIAudioTranscriptionRequest(request, { type: 'omit' });
