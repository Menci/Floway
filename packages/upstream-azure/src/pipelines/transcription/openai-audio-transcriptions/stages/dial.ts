import { azureOpenAIAudioTranscriptionUrl } from '../../../../endpoint.ts';
import { parseAzureResult, parseAzureStream } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import {
  decodeOpenAIAudioTranscriptionsResult,
  decodeOpenAIAudioTranscriptionsStream,
  type OpenAIAudioTranscriptionsPayload,
} from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIAudioTranscriptionsBody } from '@floway-dev/upstream';

const wantsStream = (payload: OpenAIAudioTranscriptionsPayload): boolean =>
  payload.entries.find(entry => entry.name === 'stream')?.value === 'true';

const decodeResult = (bytes: Uint8Array, { headers }: { headers: HttpHeaders }) => {
  const contentType = getHeader(headers, 'content-type');
  return decodeOpenAIAudioTranscriptionsResult(bytes, typeof contentType === 'string' ? contentType : undefined);
};

export const dialAzureOpenAIAudioTranscriptions = createAzureDialStage<'openaiAudioTranscriptions', { readonly stream: boolean }>({
  name: 'azure.openaiAudioTranscriptions.dial',
  prepare: async ({ endpoint, model, payload }) => ({
    url: azureOpenAIAudioTranscriptionUrl(endpoint, model.upstreamModelId),
    ...(await serializeOpenAIAudioTranscriptionsBody(payload, { type: 'omit' })),
    state: { stream: wantsStream(payload) },
  }),
  parse: ({ http, failure, state, scope }) =>
    state.stream
      ? parseAzureStream(http, failure, scope, decodeOpenAIAudioTranscriptionsStream)
      : parseAzureResult(http, failure, scope, decodeResult),
});
