import { OLLAMA_INFERENCE_PATHS } from '../../../../fetch.ts';
import { ollamaDialRequestProvides, ollamaDialResponseNeeds, ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../../common/facts.ts';
import { buildOllamaRequest } from '../../../common/lib/request.ts';
import { decodeResult, decodeStream, formatOpenAIError } from '../../../common/lib/response.ts';
import { getHeader } from '@floway-dev/http';
import { decodeOpenAIAudioTranscriptionsResult, decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIAudioTranscriptionsBody } from '@floway-dev/upstream';

const { defineStage } = ollamaFactsFor<'openaiAudioTranscriptions'>();

const requestsStream = (entries: readonly { readonly name: string; readonly value: unknown }[]): boolean =>
  entries.find(entry => entry.name === 'stream')?.value === 'true';

export const dialOpenAIAudioTranscriptions = defineStage({
  name: 'ollama.openaiAudioTranscriptions.dial',
  through: {
    request: {
      needs: ollamaEntryFor<'openaiAudioTranscriptions'>(),
      provides: ollamaDialRequestProvides,
      consumes: ['payload'],
    },
    response: {
      needs: ollamaDialResponseNeeds,
      provides: ollamaExitFor<'openaiAudioTranscriptions'>(),
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { payload, ...rest } = facts;
    const wantsStream = requestsStream(payload.entries);
    const { body, contentType } = await serializeOpenAIAudioTranscriptionsBody(
      payload,
      { type: 'replace', value: rest.model.upstreamModelId },
    );
    const request = buildOllamaRequest(
      rest['http.headers'],
      rest.upstream,
      OLLAMA_INFERENCE_PATHS.openaiAudioTranscriptions,
      body,
      contentType,
    );
    const { 'http.error': failure, ...answer } = await scope.next({ ...rest, ...request });
    const parsed = wantsStream
      ? await decodeStream(answer.http, failure, scope, formatOpenAIError, decodeOpenAIAudioTranscriptionsStream)
      : await decodeResult(answer.http, failure, scope, formatOpenAIError, (bytes, head) => {
          const mediaType = getHeader(head.headers, 'content-type');
          return decodeOpenAIAudioTranscriptionsResult(bytes, typeof mediaType === 'string' ? mediaType : undefined);
        });
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
