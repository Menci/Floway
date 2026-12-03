import { gatewayOperationFacts } from '../../../common/facts.ts';
import { toBodyBuffer } from '../../../common/lib/body-reader.ts';
import { invalidRequestResponse } from '../../../common/lib/error-envelope.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isMultipartFormDataMediaType, type MultipartFile } from '@floway-dev/protocols/common';
import type { OpenAIAudioTranscriptionsPayload } from '@floway-dev/protocols/openai-audio';

const fileToMultipartFile = async (file: File): Promise<MultipartFile> => ({
  name: file.name,
  mediaType: file.type || 'application/octet-stream',
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const openaiAudioTranscriptionsParseStage =
  gatewayOperationFacts<'openaiAudioTranscriptions'>().defineStage({
    name: 'parse:openai-audio-transcriptions',
    through: {
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
          'serve.startedAt': required<number>(),
        },
        provides: {
          requestedModel: required<string>(),
          payload: required<OpenAIAudioTranscriptionsPayload>(),
        },
        consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
        },
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
      },
    },
    execute: async (facts, scope) => {
      const invalid = (message: string) => {
        scope.services.dump?.error('gateway');
        return { http: invalidRequestResponse(message) };
      };

      const contentType = getHeader(facts['http.headers'], 'content-type');
      if (!isMultipartFormDataMediaType(contentType)) {
        return invalid('OpenAI Audio Transcriptions request body must use multipart/form-data.');
      }

      const bytes = facts['http.body'] ?? new Uint8Array(0);
      let form: FormData;
      try {
        form = await new Response(toBodyBuffer(bytes), { headers: { 'content-type': contentType } }).formData();
      } catch {
        return invalid('OpenAI Audio Transcriptions request body must be valid multipart/form-data.');
      }

      const model = form.get('model');
      if (typeof model !== 'string' || model.length === 0) {
        return invalid('OpenAI Audio Transcriptions request body must include a model field.');
      }

      const files = form.getAll('file');
      if (files.length === 0 || files.some(file => typeof file === 'string')) {
        return invalid('OpenAI Audio Transcriptions request body must include a file upload.');
      }

      const entries: Array<{ readonly name: string; readonly value: string | MultipartFile }> = [];
      for (const [name, value] of form.entries()) {
        entries.push({
          name,
          value: typeof value === 'string' ? value : await fileToMultipartFile(value),
        });
      }

      scope.services.dump?.requestedModel(model);
      if (form.get('stream') === 'true') {
        scope.services.dump?.setWantsStream(true);
      }

      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': _body,
        'serve.startedAt': _startedAt,
        ...rest
      } = facts;
      return await scope.next({
        ...rest,
        requestedModel: model,
        payload: { entries },
      });
    },
  });
