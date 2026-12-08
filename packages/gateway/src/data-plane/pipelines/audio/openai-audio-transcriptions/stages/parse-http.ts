import {
  gatewayHttpSpaces,
  openaiApiErrorPayload,
} from '../../../common/index.ts';
import { getHeader, required } from '@floway-dev/pipeline';
import { isMultipartFormDataMediaType } from '@floway-dev/protocols/common';

// Validates multipart parts parsed by the HTTP host so downstream stages
// receive ordered byte-valued UploadedFile entries with a non-empty model and file upload.
export const parseOpenAIAudioTranscriptionsHttpStage = gatewayHttpSpaces.openaiAudioTranscriptions.stage.step({
  name: 'gateway:openai-audio-transcriptions:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': body, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
    if (!isMultipartFormDataMediaType(contentType)) {
      return invalid('OpenAI Audio Transcriptions request body must use multipart/form-data.');
    }

    if (body.kind !== 'multipart') {
      return invalid('OpenAI Audio Transcriptions request body must be valid multipart/form-data.');
    }

    const modelPart = body.parts.find(part => part.name === 'model');
    if (modelPart === undefined || typeof modelPart.value !== 'string' || modelPart.value.length === 0) {
      return invalid('OpenAI Audio Transcriptions request body must include a model field.');
    }

    const fileParts = body.parts.filter(part => part.name === 'file');
    if (fileParts.length === 0 || fileParts.some(part => typeof part.value === 'string')) {
      return invalid('OpenAI Audio Transcriptions request body must include a file upload.');
    }

    const streamPart = body.parts.find(part => part.name === 'stream');
    if (streamPart?.value === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: modelPart.value,
      payload: { entries: body.parts },
    });
  },
});
