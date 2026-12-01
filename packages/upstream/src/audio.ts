import { serializeMultipartBody, uploadFile } from './multipart.ts';
import type { OpenAIAudioTranscriptionsPayload } from '@floway-dev/protocols/openai-audio';

export type OpenAIAudioTranscriptionsModelField =
  | { readonly type: 'replace'; readonly value: string }
  | { readonly type: 'omit' };

export const serializeOpenAIAudioTranscriptionsBody = async (
  request: OpenAIAudioTranscriptionsPayload,
  modelField: OpenAIAudioTranscriptionsModelField,
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> => {
  const form = new FormData();
  for (const entry of request.entries) {
    if (entry.name === 'model') {
      if (modelField.type === 'replace') form.append(entry.name, modelField.value);
    } else if (typeof entry.value === 'string') {
      form.append(entry.name, entry.value);
    } else {
      const file = uploadFile(entry.value);
      form.append(entry.name, file, file.name);
    }
  }
  return await serializeMultipartBody(form);
};
