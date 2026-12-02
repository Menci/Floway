import { encodeMultipartFormData, type EncodedHttpBody, type MultipartFormField } from './multipart.ts';
import type { OpenAIAudioTranscriptionsPayload } from '@floway-dev/protocols/openai-audio';

type OpenAIAudioTranscriptionModelField =
  | { readonly type: 'replace'; readonly value: string }
  | { readonly type: 'omit' };

const serializeOpenAIAudioTranscriptionBody = (
  payload: OpenAIAudioTranscriptionsPayload,
  modelField: OpenAIAudioTranscriptionModelField,
): EncodedHttpBody => {
  const fields: MultipartFormField[] = [];
  for (const entry of payload.entries) {
    if (entry.name === 'model') {
      if (modelField.type === 'replace') {
        fields.push({ name: entry.name, value: modelField.value });
      }
    } else {
      fields.push(entry);
    }
  }
  return encodeMultipartFormData(fields);
};

export const serializeModelFieldOpenAIAudioTranscriptionBody = (
  payload: OpenAIAudioTranscriptionsPayload,
  model: string,
): EncodedHttpBody => serializeOpenAIAudioTranscriptionBody(payload, { type: 'replace', value: model });

export const serializeModelPathOpenAIAudioTranscriptionBody = (
  payload: OpenAIAudioTranscriptionsPayload,
): EncodedHttpBody => serializeOpenAIAudioTranscriptionBody(payload, { type: 'omit' });
